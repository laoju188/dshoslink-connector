import { createHash } from 'node:crypto'
import type { ArtifactOrigin } from './artifact-origin.js'
import type { ArtifactSource } from './artifact-source.js'
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES } from './session-image-contract.js'
import { validTaskOperationId } from './session-task-receipts.js'

export const ARTIFACT_READ_PATH = '/dshos/v1/artifact-read'
export const ARTIFACT_READ_REQUEST_MAX_BYTES = 4 * 1024
export const ARTIFACT_READ_RESPONSE_MAX_BYTES = 180 * 1024
export const ARTIFACT_READ_CHUNK_BYTES = SESSION_IMAGE_CHUNK_BYTES
export const ARTIFACT_READ_PAGE_MAX_BYTES = SESSION_IMAGE_MAX_BYTES
export const ARTIFACT_CATALOG_PAGE_SIZE = 2

export interface ArtifactReadPrincipal {
  readonly accountBindingId: string
  readonly computerId: string
  readonly pairingId: string
}

export interface ArtifactReadTarget {
  readonly workspaceId: string
  readonly sessionId: string
  readonly artifactId: string
  readonly version: string
}

export type ArtifactObjectRead =
  | (ArtifactReadTarget & { readonly action: 'manifest' })
  | (ArtifactReadTarget & { readonly action: 'summary'; readonly manifestDigest: string })
  | (ArtifactReadTarget & { readonly action: 'page_summary'; readonly manifestDigest: string;
    readonly page: number; readonly pageDigest: string })
  | (ArtifactReadTarget & { readonly action: 'page'; readonly manifestDigest: string;
    readonly page: number; readonly pageDigest: string; readonly totalBytes: number; readonly offset: number })

export type ArtifactCatalogRequest = Pick<ArtifactReadTarget, 'sessionId'> &
  { readonly action: 'catalog'; readonly cursor: string }
type ArtifactReadRequest = ArtifactObjectRead | ArtifactCatalogRequest | { readonly action: 'capabilities' }

export interface ArtifactCatalogEntry extends Pick<ArtifactReadTarget, 'artifactId' | 'version'> {
  readonly manifestDigest: string
  readonly sourceDigest: string
  readonly answerSeq: number
  readonly answerMessageId: string
  readonly answerBlockIndex: number
  readonly answerRevision: string
}

export interface ArtifactCatalogPage {
  readonly entries: readonly ArtifactCatalogEntry[]
  readonly nextCursor: string
}

export interface ArtifactReadPage {
  readonly page: number
  readonly bytes: number
  readonly sha256: string
  readonly width: number
  readonly height: number
}

export interface ArtifactReadManifest {
  readonly artifactId: string
  readonly version: string
  readonly templateVersion: string
  readonly sourceDigest: string
  readonly manifestDigest: string
  readonly pages: readonly ArtifactReadPage[]
}

export type ArtifactIndexedRead =
  | { readonly status: 'ready'; readonly manifest: ArtifactReadManifest; readonly source: ArtifactSource;
    readonly origin?: ArtifactOrigin; readonly segment?: Buffer; readonly pageBlocks?: ArtifactSource['blocks'] }
  | { readonly status: 'unauthorized' | 'unavailable' | 'damaged' | 'stale' | 'out_of_range' }

export interface ArtifactIndexedReader {
  readIndexed(ownerScope: string, request: ArtifactObjectRead, authorized: () => boolean): Promise<ArtifactIndexedRead>
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const bindingId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value)
// The desktop session directory represents an ungrouped session with an empty workspace ID.
const workspaceId = (value: unknown) => value === '' || bindingId(value)
const objectId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value)
const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const artifactCatalogCursor = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || validTaskOperationId(value))

/** One stable lookup scope, independent of a particular authenticated connection. */
export function artifactReadOwner(
  principal: ArtifactReadPrincipal, target: Pick<ArtifactReadTarget, 'workspaceId' | 'sessionId'>,
): string | undefined {
  const owner = [principal.accountBindingId, principal.computerId, principal.pairingId]
  if (!owner.every(bindingId) || !workspaceId(target.workspaceId) || !bindingId(target.sessionId)) return
  return createHash('sha256').update(JSON.stringify(['artifact-read-scope-v1', ...owner, target.workspaceId, target.sessionId])).digest('hex')
}

export function parseArtifactReadRequest(body: Uint8Array): ArtifactReadRequest | undefined {
  if (!(body instanceof Uint8Array) || body.byteLength < 1 || body.byteLength > ARTIFACT_READ_REQUEST_MAX_BYTES) return
  try {
    const text = utf8.decode(body)
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || JSON.stringify(parsed) !== text) return
    const value = parsed as Record<string, unknown>
    if (value.type !== 'artifact_read_request' || value.protocolVersion !== 1) return
    const fields = ['type', 'protocolVersion', 'action']
    if (value.action === 'catalog') {
      if (!bindingId(value.sessionId) || !artifactCatalogCursor(value.cursor)) return
      fields.push('sessionId', 'cursor')
    } else if (value.action !== 'capabilities') {
      if (!workspaceId(value.workspaceId) || !bindingId(value.sessionId) || !objectId(value.artifactId) || !objectId(value.version)) return
      fields.push('workspaceId', 'sessionId', 'artifactId', 'version')
      if (value.action === 'summary' || value.action === 'page' || value.action === 'page_summary') {
        if (!digest(value.manifestDigest)) return
        fields.push('manifestDigest')
      }
      if (value.action === 'page' || value.action === 'page_summary') {
        const { page, offset, pageDigest, totalBytes } = value
        if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 20 || !digest(pageDigest)) return
        fields.push('page', 'pageDigest')
        if (value.action === 'page') {
          if (typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > ARTIFACT_READ_PAGE_MAX_BYTES
            || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= totalBytes
            || offset % ARTIFACT_READ_CHUNK_BYTES !== 0) return
          fields.push('totalBytes', 'offset')
        }
      } else if (value.action !== 'manifest' && value.action !== 'summary') return
    }
    return Object.keys(value).length === fields.length && fields.every(name => Object.hasOwn(value, name))
      ? value as unknown as ArtifactReadRequest : undefined
  } catch { return undefined }
}
