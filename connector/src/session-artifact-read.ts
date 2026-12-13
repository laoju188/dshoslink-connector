import { createHash } from 'node:crypto'
import { artifactTemplateVersion } from './artifact-source.js'
import { artifactPlainText } from './artifact-summary.js'
import {
  ARTIFACT_READ_CHUNK_BYTES, ARTIFACT_READ_PAGE_MAX_BYTES, ARTIFACT_READ_PATH, ARTIFACT_READ_REQUEST_MAX_BYTES,
  ARTIFACT_READ_RESPONSE_MAX_BYTES, artifactReadOwner, parseArtifactReadRequest,
  type ArtifactCatalogPage, type ArtifactIndexedRead, type ArtifactIndexedReader, type ArtifactObjectRead,
  type ArtifactReadPrincipal, type ArtifactReadTarget,
} from './artifact-read-contract.js'
import type { DshQueueIdentityLease } from './dsh-message-queue-identity.js'
import type { PairingAuthorizationBinding } from './pairing-auth.js'
import type { PairingV1HttpRequest, PairingV1HttpResponse } from './pairing-backend.js'
import type { TaskArtifactReference } from './session-task-contract.js'
import type { AcceptedTask } from './session-task-receipts.js'

export interface ArtifactBindingAuthorizer {
  authorizePairing(authorization: unknown, connectionGeneration: unknown): PairingAuthorizationBinding | undefined
}

interface ArtifactIndexedAccess {
  readonly reader: ArtifactIndexedReader
  authorizeSession(principal: ArtifactReadPrincipal, target: ArtifactReadTarget, signal?: AbortSignal):
    Promise<{ assertCurrent(): void } | undefined>
}

type ReadIdentity = Pick<DshQueueIdentityLease, 'identity' | 'assertCurrent'>
type SessionScope = { readonly sessionId: string; readonly workspaceId?: string }

export interface ScopedArtifactReader {
  readonly workspaceId: string
  assertCurrent(): void
  read(request: ArtifactObjectRead): Promise<ArtifactIndexedRead>
  catalog(cursor: string): Promise<ArtifactCatalogPage>
  taskResult?(task: AcceptedTask): Promise<TaskArtifactReference | undefined>
}

export interface ArtifactTrustedAccess {
  available(): boolean
  openSession(identity: ReadIdentity, scope: SessionScope, signal?: AbortSignal): Promise<ScopedArtifactReader | undefined>
}

export type ArtifactReadAccess = ArtifactIndexedAccess | ArtifactTrustedAccess

export type ArtifactReadDependencies = ArtifactReadAccess & {
  loadIdentity(): Promise<Pick<DshQueueIdentityLease, 'identity' | 'assertCurrent'>>
}

const empty = (status: number): PairingV1HttpResponse => ({ status, body: '' })
const statuses = { unauthorized: 401, unavailable: 404, damaged: 422, stale: 409, out_of_range: 400 } as const

function result(body: object, canDeliver: () => boolean): PairingV1HttpResponse {
  const text = JSON.stringify(body)
  if (!canDeliver()) return empty(401)
  return Buffer.byteLength(text) <= ARTIFACT_READ_RESPONSE_MAX_BYTES
    ? { status: 200, contentType: 'application/json', body: text, canDeliver } : empty(503)
}

export class SessionArtifactReadService {
  private active = false
  private disposed = false

  constructor(private readonly authorizer: Partial<ArtifactBindingAuthorizer>, private readonly source: ArtifactReadDependencies) {}

  dispose(): void { this.disposed = true }

  async handle(request: PairingV1HttpRequest): Promise<PairingV1HttpResponse> {
    if (request.path !== ARTIFACT_READ_PATH) return empty(400)
    if (request.method !== 'POST') return empty(405)
    if (request.body.byteLength > ARTIFACT_READ_REQUEST_MAX_BYTES) return empty(413)
    if (request.contentType !== 'application/json') return empty(400)
    const parsed = parseArtifactReadRequest(request.body)
    if (!parsed) return empty(400)
    const { authorization, connectionGeneration, signal } = request
    if (this.disposed || signal?.aborted || typeof authorization !== 'string' || typeof connectionGeneration !== 'string') return empty(401)
    let initial: PairingAuthorizationBinding | undefined
    try {
      const binding = this.authorizer.authorizePairing?.(authorization, connectionGeneration)
      if (binding) initial = { ...binding }
    } catch { return empty(401) }
    if (!initial) return empty(401)
    const paired = initial
    const authenticated = (): boolean => {
      if (this.disposed || signal?.aborted) return false
      try {
        const current = this.authorizer.authorizePairing?.(authorization, connectionGeneration)
        return current?.pairingId === paired.pairingId && current.mobilePublicKeyRaw === paired.mobilePublicKeyRaw
      } catch { return false }
    }
    return this.read(parsed, authenticated, paired.pairingId, signal)
  }

  /** The official desktop service validates its UI Peer; this still requires the active Link binding. */
  async handleDesktop(body: string, currentBinding: () => PairingAuthorizationBinding | undefined,
    signal?: AbortSignal): Promise<PairingV1HttpResponse> {
    if (typeof body !== 'string' || Buffer.byteLength(body) > ARTIFACT_READ_REQUEST_MAX_BYTES) return empty(400)
    const parsed = parseArtifactReadRequest(Buffer.from(body))
    if (!parsed || !('openSession' in this.source)) return empty(400)
    const binding = currentBinding()
    if (!binding) return empty(404)
    const { pairingId, mobilePublicKeyRaw } = binding
    return this.read(parsed, () => {
      if (this.disposed || signal?.aborted) return false
      try {
        const current = currentBinding()
        return current?.pairingId === pairingId && current.mobilePublicKeyRaw === mobilePublicKeyRaw
      } catch { return false }
    }, pairingId, signal)
  }

  private async read(parsed: NonNullable<ReturnType<typeof parseArtifactReadRequest>>, authenticated: () => boolean,
    expectedPairing: string, signal?: AbortSignal): Promise<PairingV1HttpResponse> {
    if (!authenticated()) return empty(401)
    if (this.active) return empty(409)
    this.active = true
    let permitted = authenticated
    try {
      const lease = await this.source.loadIdentity()
      const { accountBindingId, computerId, pairingId } = lease.identity
      const principal = Object.freeze({ accountBindingId, computerId, pairingId })
      const samePrincipal = (): boolean => {
        if (!authenticated() || pairingId !== expectedPairing) return false
        try { lease.assertCurrent(); return true } catch { return false }
      }
      permitted = samePrincipal
      if (!permitted()) return empty(401)
      const readAccess = this.source
      const trusted = 'openSession' in readAccess ? readAccess : undefined
      if (trusted && !trusted.available()) return empty(404)
      if (parsed.action === 'capabilities') {
        return result({ type: 'artifact_read_capabilities', protocolVersion: 1,
          actions: trusted ? ['manifest', 'summary', 'page', 'catalog'] : ['manifest', 'summary', 'page'],
          pageBytes: ARTIFACT_READ_PAGE_MAX_BYTES, chunkBytes: ARTIFACT_READ_CHUNK_BYTES },
        trusted ? () => samePrincipal() && trusted.available() : permitted)
      }
      const scope = { sessionId: parsed.sessionId, workspaceId: parsed.action === 'catalog' ? undefined : parsed.workspaceId }
      const scoped = trusted && await trusted.openSession(lease, scope, signal)
      if (!samePrincipal()) return empty(401)
      if (trusted && !scoped) return empty(404)

      const useLease = (access: { assertCurrent(): void }): void => {
        permitted = (): boolean => {
          if (!samePrincipal()) return false
          try { access.assertCurrent(); return true } catch { return false }
        }
      }
      if (scoped) useLease(scoped)
      if (parsed.action === 'catalog') {
        if (!scoped) return empty(404)
        if (!permitted()) return empty(401)
        const page = await scoped.catalog(parsed.cursor)
        return result({ type: 'artifact_catalog', protocolVersion: 1, workspaceId: scoped.workspaceId,
          sessionId: scope.sessionId, nextCursor: page.nextCursor, entries: page.entries }, permitted)
      }

      const target = Object.freeze({ workspaceId: parsed.workspaceId, sessionId: parsed.sessionId,
        artifactId: parsed.artifactId, version: parsed.version })
      let read: ArtifactIndexedRead
      if (scoped) {
        if (!permitted()) return empty(401)
        read = await scoped.read(parsed)
      } else if ('reader' in readAccess) {
        const owner = artifactReadOwner(principal, target)
        if (!owner) return empty(401)
        const access = await readAccess.authorizeSession(principal, target, signal)
        if (!permitted()) return empty(401)
        if (!access) return empty(404)
        useLease(access)
        if (!permitted()) return empty(401)
        read = await readAccess.reader.readIndexed(owner, parsed, permitted)
      } else {
        return empty(404)
      }
      if (!permitted()) return empty(401)
      if (read.status !== 'ready') return { ...empty(statuses[read.status]), canDeliver: permitted }
      const { manifest, source, segment } = read
      if (manifest.artifactId !== target.artifactId || manifest.version !== target.version
        || (parsed.action !== 'manifest' && parsed.manifestDigest !== manifest.manifestDigest)) {
        return { ...empty(409), canDeliver: permitted }
      }
      const ref = { protocolVersion: 1, ...target, templateVersion: manifest.templateVersion,
        manifestDigest: manifest.manifestDigest, sourceDigest: manifest.sourceDigest }
      if (parsed.action === 'manifest') return result({ type: 'artifact_manifest', ...ref, pages: manifest.pages }, permitted)
      if (parsed.action === 'summary' || parsed.action === 'page_summary') {
        const selected = parsed.action === 'summary' ? source.blocks : read.pageBlocks
        if (selected === undefined) return { ...empty(404), canDeliver: permitted }
        const blocks = selected.map(block => {
          if (block.kind === 'chart') return { kind: block.kind, title: block.title, unit: block.unit,
            points: block.points.map(({ label, value }) => ({ label, value })) }
          if (manifest.templateVersion === artifactTemplateVersion && parsed.action === 'summary' && block.kind === 'paragraph') {
            return { ...block, text: artifactPlainText(block.text) }
          }
          return block
        })
        if (parsed.action === 'summary') return result({ type: 'artifact_summary', ...ref, title: source.title, blocks }, permitted)
        const page = manifest.pages[parsed.page - 1]
        if (!page || page.sha256 !== parsed.pageDigest) return { ...empty(409), canDeliver: permitted }
        return result({ type: 'artifact_page_summary', ...ref, page: page.page, pageDigest: page.sha256,
          title: source.title, blocks }, permitted)
      }
      if (!segment) return empty(503)
      const page = manifest.pages[parsed.page - 1]!
      return result({ type: 'artifact_page_segment', ...ref, page: parsed.page, pageDigest: page.sha256,
        totalBytes: page.bytes, offset: parsed.offset, chunkDigest: createHash('sha256').update(segment).digest('hex'),
        last: parsed.offset + segment.byteLength === page.bytes, data: segment.toString('base64url') }, permitted)
    } catch {
      return empty(permitted() ? 503 : 401)
    } finally {
      this.active = false
    }
  }
}
