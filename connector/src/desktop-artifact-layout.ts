import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { artifactBoundInputDigest, proveDesktopArtifactOrigin, readArtifactAnswerEvidence, sameArtifactAnswer,
  type ArtifactOrigin } from './artifact-origin.js'
import type { ArtifactSessionLease } from './artifact-session-authority.js'
import { artifactEditingEnabled } from './artifact-release-policy.js'
import { decodeArtifactSource, type ArtifactSource } from './artifact-source.js'
import { artifactPlainText } from './artifact-summary.js'
import type { ArtifactOperation } from './artifact-work.js'
import type { DesktopFeatureResult, DesktopLayoutRequest } from './desktop-feature-contract.js'
import { taskDigest } from './session-task-receipts.js'

const quota = 128 * 1024 * 1024
export const layoutReservation = 4 * 1024 * 1024

export async function openArtifactWriter(profile: string, current: () => boolean) {
  const { ArtifactWork } = await import('./artifact-work.js')
  const { ArtifactPublication } = await import('./artifact-publication.js')
  const directory = join(profile, 'artifact-storage-v1')
  if (!current()) throw Error('artifact_layout_revoked')
  await mkdir(directory).catch(error => { if (error?.code !== 'EEXIST') throw error })
  if (!current()) throw Error('artifact_layout_revoked')
  const work = await ArtifactWork.open(directory, quota)
  try {
    const publication = await ArtifactPublication.open(work, join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', 'msyh.ttc'))
    return { work, publication, close: () => { publication.close(); work.close() } }
  } catch (error) { work.close(); throw error }
}

function answerLayout(text: readonly string[], legacy: boolean): ArtifactSource {
  const paragraphs = text.flatMap(block => block.split(/\r?\n/u)).map(line => line.trim()).filter(Boolean)
  const heading = /^#{1,6}\s+/u
  const first = paragraphs[0]?.replace(heading, '').trim() || '会话图文'
  if (legacy) return { protocolVersion: 1, title: first.slice(0, 120),
    blocks: paragraphs.map(line => ({ kind: 'paragraph', text: line })) }
  const lead = artifactPlainText(first)
  const explicitTitle = paragraphs.length > 1 && heading.test(paragraphs[0]!) && Array.from(lead).length <= 28
  const clauses = lead.split(/[，。！？；：]/u).map(clause => clause.trim()).filter(Boolean)
  // Prefer a short claim from the body over an opening example or preamble.
  const claim = clauses.slice(1).find(clause => clause.length >= 9 && clause.length <= 28)
  const title = explicitTitle ? lead : claim ?? '会话要点'
  let body = paragraphs.slice(explicitTitle ? 1 : 0)
  if (paragraphs.length === 1 && lead === first) {
    const parts = first.match(/[^，。！？；：]+[，。！？；：]?/gu) ?? []
    const selected = parts.findIndex(part => part.replace(/[，。！？；：]$/u, '').trim() === title)
    if (selected > 0 && selected < parts.length - 1) {
      body = [parts.slice(0, selected).join('').replace(/[，；：]$/u, '。'), parts.slice(selected + 1).join('').trim()]
    }
  }
  const blocks = body.map(line => heading.test(line)
    ? { kind: 'heading' as const, text: artifactPlainText(line.replace(heading, '')) }
    : { kind: 'paragraph' as const, text: line })
  return { protocolVersion: 1, title, blocks }
}

/** No conversation or model mutation. One explicit local operation publishes one immutable version. */
export async function layoutDesktopArtifact(ctx: Pick<Context, 'get'>, profile: string, lease: ArtifactSessionLease,
  request: DesktopLayoutRequest, current: () => boolean, signal: AbortSignal): Promise<DesktopFeatureResult> {
  if (!artifactEditingEnabled) return { status: 'unavailable' }
  const evidence = await readArtifactAnswerEvidence(ctx, lease, request, signal)
  if (!current()) return { status: 'unauthorized' }
  if (!evidence || evidence.anchor.answerMessageId !== request.answerMessageId) return { status: 'unavailable' }
  const { anchor } = evidence
  const artifactId = request.method === 'artifacts.layout' ? `layout-${request.operationId}` : request.artifactId
  const version = `v-${request.operationId}`
  const baseVersion = request.method === 'artifacts.relayout'
    ? { version: request.baseVersion, sourceDigest: request.sourceDigest } : undefined
  const { artifactLegacyTemplateVersion, artifactTemplateVersion } = await import('./artifact-render.js')
  const matchOrigin = async (origin: ArtifactOrigin | undefined) =>
    current() && !!origin && 'originKind' in origin && sameArtifactAnswer(origin, anchor)
  if (!current()) return { status: 'unauthorized' }
  const writer = await openArtifactWriter(profile, current)
  const { work, publication } = writer
  try {
    if (!current()) return { status: 'unauthorized' }
    const templateVersion = work.findOperation(lease.ownerScope, request.operationId)?.templateVersion ?? artifactTemplateVersion
    let source: ArtifactSource
    if (request.method === 'artifacts.relayout') {
      const ref = await publication.readPublishedReference(lease, {
        workspaceId: lease.workspaceId, sessionId: lease.sessionId, artifactId, version: request.baseVersion,
      }, matchOrigin)
      if (!current()) return { status: 'unauthorized' }
      const parent = ref && work.findVersion(lease.ownerScope, artifactId, request.baseVersion)
      const prior = parent && work.readSource(parent)
      if (!ref || !prior || prior.digest !== request.sourceDigest || request.baseVersion === version) {
        return { status: 'unavailable' }
      }
      source = { ...prior.source, title: request.title }
    } else source = answerLayout(evidence.text, templateVersion === artifactLegacyTemplateVersion)
    const normalized = decodeArtifactSource(Buffer.from(JSON.stringify(source)))
    if (!normalized) return { status: 'unsupported_content' }
    const canonical = JSON.stringify(normalized)
    const sourceDigest = taskDigest(canonical)
    const target = { artifactId, version, templateVersion }
    const operation: ArtifactOperation = { ...target, ownerScope: lease.ownerScope, operationId: request.operationId,
      originalInputDigest: artifactBoundInputDigest(anchor, target, sourceDigest, baseVersion) }
    const proof = await proveDesktopArtifactOrigin(ctx, lease, anchor, operation, sourceDigest, baseVersion, signal)
    if (!current()) return { status: 'unauthorized' }
    if (!proof) return { status: 'unavailable' }
    const reserve = work.reserve(operation, layoutReservation)
    if (reserve !== 'reserved') return { status: reserve === 'conflict' ? 'conflict' : 'unavailable' }
    const saved = work.commitSource(operation, Buffer.from(canonical), () => false, proof)
    if (saved !== 'saved') return { status: saved === 'conflict' ? 'conflict' : 'unavailable' }
    const published = await publication.publish(operation, current)
    if (!current()) return { status: 'unauthorized' }
    if (published.status !== 'ready') return { status: published.status === 'busy' ? 'unknown' : 'unavailable' }
    const reference = await publication.readPublishedReference(lease, {
      workspaceId: lease.workspaceId, sessionId: lease.sessionId, artifactId, version,
    }, matchOrigin)
    if (!reference) return { status: 'unknown' }
    return { status: 'ready', operationId: request.operationId, sessionId: lease.sessionId,
      answerMessageId: anchor.answerMessageId, artifactId, version,
      manifestDigest: reference.manifestDigest, sourceDigest: reference.sourceDigest }
  } finally { writer.close() }
}
