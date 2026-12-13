import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ArtifactCatalogEntry } from '../artifact-read-contract.js'
import type { ArtifactSource } from '../artifact-source.js'
import { supportedArtifactTemplate } from '../artifact-template.js'
import type { DesktopArtifactReadResult } from '../artifact-desktop-remote.js'
import type { DesktopFeatureResult } from '../desktop-feature-contract.js'
import { remoteValue, type RemoteResult } from './remote-result.js'
import { newRecommendationOperationId } from './recommendation-setting.js'
import type { DesktopTaskClient } from './role-catalog-control.js'
import { ArtifactModelControl } from './artifact-model-control.js'

export interface DesktopArtifactClient { read(body: string): Promise<RemoteResult<DesktopArtifactReadResult>> }

interface Card extends ArtifactCatalogEntry { readonly workspaceId: string; readonly sessionId: string }
interface Catalog { workspaceId: string; sessionId: string; entries: ArtifactCatalogEntry[]; nextCursor: string }
interface Page { page: number; bytes: number; sha256: string; width: number; height: number }
interface ObjectReference extends Pick<Card, 'workspaceId' | 'sessionId' | 'artifactId' | 'version' | 'manifestDigest' | 'sourceDigest'> {
  type: string; protocolVersion: number; templateVersion: string
}
interface Manifest extends ObjectReference { pages: Page[] }
interface Summary extends ObjectReference { title: string; blocks: ArtifactSource['blocks']; page?: number; pageDigest?: string }
interface Segment extends ObjectReference { page: number; pageDigest: string; offset: number;
  totalBytes: number; chunkDigest: string; last: boolean; data: string }

const chunkBytes = 128 * 1024
const maxPageBytes = 4 * 1024 * 1024
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const keyOf = (card: ArtifactCatalogEntry) => JSON.stringify([card.artifactId, card.version])
const emptyCards: readonly Card[] = []

class ArtifactReadError extends Error {
  constructor(readonly status: number) { super('artifact_read') }
}

async function read<T>(remote: DesktopArtifactClient, action: string, fields: object): Promise<T> {
  const response = remoteValue(await remote.read(JSON.stringify({ type: 'artifact_read_request', protocolVersion: 1, action, ...fields })))
  if (response.status !== 200 || response.body.length > 184320) throw new ArtifactReadError(response.status)
  const value = JSON.parse(response.body)
  if (!value || value.protocolVersion !== 1 || value.type !== 'artifact_' + action &&
    !(action === 'page' && value.type === 'artifact_page_segment')) throw Error('artifact_response')
  return value as T
}

class SessionArtifactCards {
  private cards: readonly Card[] = emptyCards
  private readonly listeners = new Set<() => void>()
  private epoch = 0
  private retries = 0
  private retryTimer: number | undefined

  constructor(readonly remote: DesktopArtifactClient, readonly sessionId: string, private readonly removed: () => void) {}

  snapshot = (): readonly Card[] => this.cards

  refresh = (): void => {
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.retries = 0
    if (this.listeners.size) void this.load(++this.epoch)
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1) void this.load(++this.epoch)
    else if (this.retryTimer !== undefined) this.retry(this.epoch)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.epoch++
        if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer)
        this.retryTimer = undefined
        this.retries = 0
        this.cards = emptyCards
        this.removed()
      }
    }
  }

  private retry(epoch: number): void {
    if (this.epoch !== epoch || this.retryTimer === undefined) return
    window.clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.retries++
    void this.load(epoch)
  }

  private async load(epoch: number): Promise<void> {
    let cursor = '', workspace: string | undefined
    const seen = new Map<string, Card>()
    try {
      do {
        const next = await read<Catalog>(this.remote, 'catalog', { sessionId: this.sessionId, cursor })
        if (this.epoch !== epoch) return
        if (next.sessionId !== this.sessionId || typeof next.workspaceId !== 'string' ||
          (workspace !== undefined && workspace !== next.workspaceId) || !Array.isArray(next.entries) || next.entries.length > 2 ||
          !/^(?:[A-Za-z0-9_-]{21}[AQgw])?$/.test(next.nextCursor) ||
          (next.nextCursor !== '' && next.nextCursor <= cursor)) throw Error('artifact_catalog')
        workspace = next.workspaceId
        for (const entry of next.entries) {
          if (typeof entry.answerMessageId !== 'string' || typeof entry.artifactId !== 'string' ||
            typeof entry.version !== 'string' || !digest(entry.manifestDigest) || !digest(entry.sourceDigest)) throw Error('artifact_card')
          const card: Card = { ...entry, workspaceId: workspace, sessionId: this.sessionId }
          const previous = seen.get(keyOf(card))
          if (previous && JSON.stringify(previous) !== JSON.stringify(card)) throw Error('artifact_card_changed')
          seen.set(keyOf(card), card)
        }
        cursor = next.nextCursor
        this.cards = [...seen.values()]
        for (const current of this.listeners) current()
      } while (cursor && this.epoch === epoch)
    } catch (error) {
      if (this.epoch !== epoch) return
      this.cards = emptyCards
      if (error instanceof ArtifactReadError && error.status >= 500 && this.retries < 2) {
        this.retryTimer = window.setTimeout(() => this.retry(epoch), this.retries === 0 ? 1000 : 4000)
      }
      for (const current of this.listeners) current()
    }
  }
}

export interface ArtifactCardSlotProps {
  readonly messageId: string
  readonly artifacts: SessionArtifactCards
}

export function createArtifactCardSource(remote: DesktopArtifactClient) {
  const active = new Map<string, SessionArtifactCards>()
  let pending: Promise<unknown> = Promise.resolve()
  const serial: DesktopArtifactClient = {
    read(body) {
      const next = pending.then(() => remote.read(body))
      pending = next.catch(() => undefined)
      return next
    },
  }
  return (sessionId: string): Pick<ArtifactCardSlotProps, 'artifacts'> => {
    let surface = active.get(sessionId)
    if (!surface) {
      const next = new SessionArtifactCards(serial, sessionId, () => {
        if (active.get(sessionId) === next) active.delete(sessionId)
      })
      surface = next
      active.set(sessionId, next)
    }
    return { artifacts: surface }
  }
}

function sameReference(actual: ObjectReference, card: Card, templateVersion?: string): boolean {
  const templateMatches = templateVersion === undefined ? supportedArtifactTemplate(actual.templateVersion) : actual.templateVersion === templateVersion
  return templateMatches && actual.sessionId === card.sessionId && actual.workspaceId === card.workspaceId &&
    actual.artifactId === card.artifactId && actual.version === card.version &&
    actual.manifestDigest === card.manifestDigest && actual.sourceDigest === card.sourceDigest
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, '0')).join('')
}

async function displayPage(remote: DesktopArtifactClient, card: Card, pageNumber: number, check: () => void) {
  const { workspaceId, sessionId, artifactId, version, manifestDigest } = card
  const target = { workspaceId, sessionId, artifactId, version }
  const manifest = await read<Manifest>(remote, 'manifest', target)
  check()
  if (!sameReference(manifest, card) || !Array.isArray(manifest.pages) || manifest.pages.length > 20) throw Error('artifact_manifest')
  const page = manifest.pages[pageNumber - 1]
  if (!page || page.page !== pageNumber || page.width !== 960 || page.height !== 1200 ||
    !Number.isSafeInteger(page.bytes) || page.bytes < 1 || page.bytes > maxPageBytes || !digest(page.sha256)) throw Error('artifact_page')
  let summary: Summary
  try {
    summary = await read<Summary>(remote, 'page_summary', { ...target, manifestDigest, page: pageNumber, pageDigest: page.sha256 })
    if (summary.page !== pageNumber || summary.pageDigest !== page.sha256) throw Error('artifact_summary_page')
  } catch (error) {
    if (!(error instanceof ArtifactReadError) || (error.status !== 400 && error.status !== 404)) throw error
    check()
    summary = await read<Summary>(remote, 'summary', { ...target, manifestDigest })
  }
  check()
  if (!sameReference(summary, card, manifest.templateVersion) || !Array.isArray(summary.blocks)) throw Error('artifact_summary')
  const bytes = new Uint8Array(page.bytes)
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const segment = await read<Segment>(remote, 'page', { ...target, manifestDigest,
      page: pageNumber, pageDigest: page.sha256, totalBytes: page.bytes, offset })
    check()
    const length = Math.min(chunkBytes, bytes.length - offset)
    if (!sameReference(segment, card, manifest.templateVersion) || segment.page !== pageNumber || segment.pageDigest !== page.sha256 ||
      segment.totalBytes !== page.bytes || segment.offset !== offset || segment.last !== (offset + length === bytes.length) ||
      typeof segment.data !== 'string' || segment.data.length !== Math.ceil(length * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(segment.data) || !digest(segment.chunkDigest)) throw Error('artifact_segment')
    const decoded = atob(segment.data.replaceAll('-', '+').replaceAll('_', '/'))
    if (decoded.length !== length) throw Error('artifact_segment_length')
    const chunk = Uint8Array.from(decoded, value => value.charCodeAt(0))
    if (await sha256(chunk) !== segment.chunkDigest) throw Error('artifact_segment_digest')
    check()
    bytes.set(chunk, offset)
  }
  if (await sha256(bytes) !== page.sha256) throw Error('artifact_page_digest')
  check()
  return { png: new Blob([bytes], { type: 'image/png' }), summary, pageCount: manifest.pages.length }
}

function summaryRows(block: ArtifactSource['blocks'][number]): string[] {
  switch (block.kind) {
    case 'heading': case 'paragraph': return [block.text]
    case 'list': return block.items
    case 'table': return block.rows.map(row => row.map((value, index) => block.columns[index] + ' ' + value).join('，'))
    case 'chart': return [block.title, ...block.points.map(point => point.label + ' ' + point.value + block.unit)]
  }
}

function ArtifactDialog({ card, remote, close }: { card: Card; remote: DesktopArtifactClient; close(): void }) {
  const [page, setPage] = useState(1)
  const [revision, retry] = useState(0)
  const [loaded, setImage] = useState<{
    url: string; summary: Summary; pageCount: number; card: Card; page: number; revision: number
  }>()
  const image = loaded?.card === card && loaded.page === page && loaded.revision === revision ? loaded : undefined
  const [failure, setFailure] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [])
  useEffect(() => {
    let cancelled = false, url = ''
    const check = () => { if (cancelled) throw Error('artifact_closed') }
    setImage(undefined)
    setFailure(false)
    void displayPage(remote, card, page, check).then(result => {
      if (cancelled) return
      url = URL.createObjectURL(result.png)
      setImage({ url, summary: result.summary, pageCount: result.pageCount, card, page, revision })
    }).catch(() => { if (!cancelled) setFailure(true) })
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url) }
  }, [card, page, revision, remote])
  return <dialog ref={dialog} aria-label="图文成果" onCancel={close}
    style={{ maxWidth: 'min(92vw, 850px)', maxHeight: '86vh', color: 'CanvasText', backgroundColor: 'Canvas' }}>
    <button type="button" onClick={close}>返回会话</button>
    {image ? <>
      <h2>{image.summary.title}</h2>
      <p>第 {page} 页，共 {image.pageCount} 页</p>
      <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
      <button type="button" disabled={page >= image.pageCount} onClick={() => setPage(page + 1)}>下一页</button>
      <img src={image.url} style={{ display: 'block', maxWidth: '100%', height: 'auto' }} alt={image.summary.title + ' 第' + page + '页'} />
      <details><summary>{image.summary.page === undefined ? '整份文字摘要' : '本页文字摘要'}</summary>
        {image.summary.blocks.flatMap(summaryRows).map((text, index) => <p key={index}>{text}</p>)}
      </details>
    </> : failure ? <><p role="status">无法验证这份成果</p>
      <button type="button" onClick={() => retry(revision + 1)}>重试读取</button></> : <p role="status">正在读取成果…</p>}
  </dialog>
}

export function ArtifactReplyCards({ artifacts, messageId }: ArtifactCardSlotProps) {
  const cards = useSyncExternalStore(artifacts.subscribe, artifacts.snapshot)
  const [shown, setShown] = useState<Card>()
  const references = cards.filter(card => card.answerMessageId === messageId)
  return <>
    {references.map(card => <button key={keyOf(card)} type="button" onClick={() => setShown(card)}>
      查看图文成果 · {card.version}
    </button>)}
    {shown && references.includes(shown)
      ? <ArtifactDialog card={shown} remote={artifacts.remote} close={() => setShown(undefined)} /> : null}
  </>
}

export function ArtifactLayoutSlot(props: ArtifactCardSlotProps & { tasks: DesktopTaskClient }) {
  if (typeof props.messageId !== 'string' || !props.messageId) return null
  return <ArtifactLayoutControl key={JSON.stringify([props.artifacts.sessionId, props.messageId])} {...props} />
}

function ArtifactLayoutControl({ artifacts, messageId, tasks }: ArtifactCardSlotProps & { tasks: DesktopTaskClient }) {
  const cards = useSyncExternalStore(artifacts.subscribe, artifacts.snapshot)
  const [editing, setEditing] = useState(false)
  const [baseKey, setBaseKey] = useState('')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const mount = useRef<HTMLElement>(null)
  const pending = useRef<{ input: string; operationId: string; running: boolean }>()
  const versions = cards.filter(card => card.answerMessageId === messageId && card.artifactId.startsWith('layout-'))
  const base = versions.find(card => keyOf(card) === baseKey)

  async function publish(fields: { method: 'artifacts.layout' } | {
    method: 'artifacts.relayout'; artifactId: string; baseVersion: string; sourceDigest: string; title: string
  }) {
    if (pending.current?.running) return
    const input = JSON.stringify(fields)
    const operationId = pending.current?.input === input ? pending.current.operationId : newRecommendationOperationId()
    const attempt = { input, operationId, running: true }
    pending.current = attempt
    const active = () => pending.current === attempt && mount.current?.isConnected
    setBusy(true)
    setNotice('')
    try {
      const reply = remoteValue(await tasks.request(JSON.stringify({ protocolVersion: 1, workspaceId: '',
        sessionId: artifacts.sessionId, answerMessageId: messageId, operationId, ...fields })))
      if (!active()) return
      if (reply.status !== 200 || reply.body.length > 4096) throw Error('artifact_layout_response')
      const result = JSON.parse(reply.body) as DesktopFeatureResult
      if (result.status === 'unsupported_content') {
        setNotice('原答或标题中有当前排版不支持的内容。')
        return
      }
      if (result.status !== 'ready' || result.operationId !== operationId || result.sessionId !== artifacts.sessionId ||
        result.answerMessageId !== messageId || !digest(result.sourceDigest) || !digest(result.manifestDigest)) {
        throw Error('artifact_layout_response')
      }
      setNotice(editing ? '新版本已保存' : '图文已保存')
      setEditing(false)
      setTitle('')
      pending.current = undefined
    } catch {
      if (active()) setNotice('未能确认成果。可以查看当前回答的成果，或再次确认此次操作。')
    } finally {
      if (mount.current?.isConnected && (!pending.current || active())) {
        attempt.running = false
        setBusy(false)
        artifacts.refresh()
      }
    }
  }

  return <span ref={mount}>
    <button type="button" disabled={busy} onClick={() => void publish({ method: 'artifacts.layout' })}>制作图文</button>
    {versions.length ? <button type="button" disabled={busy} aria-expanded={editing}
      onClick={() => { setBaseKey(keyOf(versions[0]!)); setEditing(!editing); setNotice('') }}>修改图文标题</button> : null}
    {editing && versions.length ? <span>
      <label>原版本 <select value={baseKey} disabled={busy} onChange={event => setBaseKey(event.target.value)}>
        {versions.map(card => <option key={keyOf(card)} value={keyOf(card)}>{card.version}</option>)}
      </select></label>
      <label>新标题 <input value={title} maxLength={120} disabled={busy}
        onChange={event => setTitle(event.target.value)} /></label>
      <button type="button" disabled={busy || !base || !title.trim()} onClick={() => {
        if (base) void publish({ method: 'artifacts.relayout', artifactId: base.artifactId, baseVersion: base.version,
          sourceDigest: base.sourceDigest, title: title.trim() })
      }}>保存新版本</button>
    </span> : null}
    {busy || notice ? <span role="status">{busy ? '正在本地排版…' : notice}</span> : null}
    <ArtifactModelControl tasks={tasks} scope={{ sessionId: artifacts.sessionId, messageId }} versions={versions}
      refresh={artifacts.refresh} />
  </span>
}
