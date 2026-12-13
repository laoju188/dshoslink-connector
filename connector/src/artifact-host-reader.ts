import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { readArtifactAnswer, readArtifactAnswerEvidence, sameArtifactAnswer, type ArtifactDisplayAnchor, type ArtifactOrigin } from './artifact-origin.js'
import type { ArtifactPublication } from './artifact-publication.js'
import type { ArtifactWork } from './artifact-work.js'
import { artifactCatalogCursor, type ArtifactIndexedRead } from './artifact-read-contract.js'
import { createArtifactSessionAuthority, hostServiceIdentity, isArtifactJsonlPersistence } from './artifact-session-authority.js'
import type { ArtifactTrustedAccess, ScopedArtifactReader } from './session-artifact-read.js'
import { taskDigest } from './session-task-receipts.js'

const dependencies = ['remoteAccess', 'connection', 'typertGateway', 'workspaceRegistry', 'sessionPersistence', 'sessions']
const installed = new WeakMap<Context['fiber'], { directory: string; access: ArtifactTrustedAccess }>()
type PublicationReader = Awaited<ReturnType<typeof ArtifactPublication.openReader>>

async function withPublication<T>(directory: string, read: (reader: PublicationReader, work: ArtifactWork) => Promise<T>): Promise<T | undefined> {
  const { ArtifactWork } = await import('./artifact-work.js')
  const work = await ArtifactWork.openReader(directory).catch(error => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (!work) return
  try {
    // Import the renderer's native dependencies only for a profile that already has an artifact ledger.
    const { ArtifactPublication } = await import('./artifact-publication.js')
    const reader = await ArtifactPublication.openReader(work).catch(error => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (!reader) return
    try { return await read(reader, work) }
    finally { reader.close() }
  } finally { work.close() }
}

/** Directory and object reads share one non-owner policy on the formal desktop lifecycle. */
export function registerHostArtifactReads(ctx: Context, profile: string): ArtifactTrustedAccess {
  const directory = resolve(join(profile, 'artifact-storage-v1'))
  const previous = installed.get(ctx.fiber)
  if (previous?.directory === directory) return previous.access
  if (previous) throw Error('artifact_profile_changed')
  let active: {
    readonly ctx: Context
    readonly authority: NonNullable<ReturnType<typeof createArtifactSessionAuthority>>
    current(): boolean
  } | undefined

  const access: ArtifactTrustedAccess = {
    available: () => active?.current() === true,
    async openSession(identity, scope, requestSignal): Promise<ScopedArtifactReader | undefined> {
      const owner = active
      if (!owner?.current()) return
      const deadline = AbortSignal.timeout(12_000)
      const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline
      const workspaceId = scope.workspaceId ?? owner.authority.workspaceFor(scope.sessionId)
      if (workspaceId === undefined) return
      const lease = await owner.authority.authorize(identity, { workspaceId, sessionId: scope.sessionId }, signal)
      if (!lease || !owner.current()) return
      const assertCurrent = (): void => {
        if (active !== owner || !owner.current()) throw Error('artifact_reader_inactive')
        lease.assertCurrent()
      }
      const authorized = (): boolean => {
        try { assertCurrent(); return true } catch { return false }
      }
      const displayAnchors = new Map<number, ArtifactDisplayAnchor>()
      const confirmOrigin = async (origin: ArtifactOrigin | undefined): Promise<boolean> => {
        if (!origin || origin.workspaceId !== lease.workspaceId || origin.sessionId !== lease.sessionId ||
          origin.sessionCreatedAt !== lease.sessionCreatedAt) return false
        const evidence = await readArtifactAnswerEvidence(owner.ctx, lease, origin, signal)
        const actual = evidence?.anchor
        if (!actual || !sameArtifactAnswer(actual, origin) || !authorized()) return false
        if (!('originKind' in origin) && origin.taskResult) {
          const result = await readArtifactAnswer(owner.ctx, lease, origin.taskResult, signal)
          if (result?.answerDigest !== origin.taskResult.answerDigest || !authorized()) return false
        }
        displayAnchors.set(origin.answerSeq, evidence.display)
        return true
      }
      return {
        workspaceId: lease.workspaceId,
        assertCurrent,
        async read(request) {
          assertCurrent()
          if (request.workspaceId !== lease.workspaceId || request.sessionId !== lease.sessionId) return { status: 'unavailable' }
          const data = await withPublication<ArtifactIndexedRead>(directory, reader =>
            reader.readIndexed(lease.ownerScope, request, authorized, confirmOrigin))
          assertCurrent()
          return data ?? { status: 'unavailable' }
        },
        async catalog(cursor) {
          assertCurrent()
          if (!artifactCatalogCursor(cursor)) throw Error('artifact_catalog_cursor')
          const page = await withPublication(directory, reader => reader.readCatalog(lease, cursor, confirmOrigin))
          assertCurrent()
          if (!page) return { entries: [], nextCursor: '' }
          return { nextCursor: page.nextCursor, entries: page.entries.map(reference => ({
            artifactId: reference.artifactId, version: reference.version, manifestDigest: reference.manifestDigest,
            sourceDigest: reference.sourceDigest, answerSeq: reference.origin.answerSeq, answerMessageId: reference.origin.answerMessageId,
            ...displayAnchors.get(reference.origin.answerSeq)!,
          })) }
        },
        async taskResult(task) {
          assertCurrent()
          if (task.parentSessionId !== lease.sessionId || task.parentCreatedAt !== lease.sessionCreatedAt || task.kind === 'role') return
          return withPublication(directory, async (reader, work) => {
            const operation = work.findOperation(lease.ownerScope, task.operationId)
            if (!operation || task.inputDigest !== taskDigest(JSON.stringify([task.kind, operation.originalInputDigest, task.promptDigest]))) return
            const result = await reader.readPublishedReference(lease, { workspaceId, sessionId: lease.sessionId,
              artifactId: operation.artifactId, version: operation.version }, origin =>
              origin && !('originKind' in origin) && origin.taskKind === task.kind &&
              origin.taskChildId === task.childId && origin.taskMessageId === task.messageId &&
              (origin.taskResult !== undefined) === (task.execution === 'parent') ? confirmOrigin(origin) : Promise.resolve(false))
            assertCurrent()
            if (result) return { artifactId: result.artifactId, version: result.version,
              manifestDigest: result.manifestDigest, sourceDigest: result.sourceDigest }
          })
        },
      }
    },
  }
  const record = { directory, access }
  installed.set(ctx.fiber, record)
  ctx.effect(() => () => {
    if (installed.get(ctx.fiber) === record) installed.delete(ctx.fiber)
    active = undefined
  }, 'dshos-link-artifact-reader-registration')
  ctx.inject(dependencies, scope => {
    if (!isArtifactJsonlPersistence(scope.get('sessionPersistence'))) return
    try {
      const authority = createArtifactSessionAuthority(scope, true)
      if (!authority) return
      const instances = dependencies.map(name => hostServiceIdentity(scope.get(name)))
      const mounted = {
        ctx: scope,
        authority,
        current: (): boolean => active === mounted && dependencies.every(
          (name, index) => hostServiceIdentity(scope.get(name)) === instances[index]),
      }
      scope.effect(() => {
        active = mounted
        return () => {
          if (active === mounted) active = undefined
          authority.close()
        }
      }, 'dshos-link-artifact-reader-policy')
    } catch {
      // Duplicate/failed policy registration leaves this surface unavailable.
    }
  })
  return access
}
