import { useCallback, useEffect, useRef, useState } from 'react'
import type { RecommendationView } from '../recommendation-host.js'
import type { RecommendationClientState } from '../recommendation-observation.js'
import { MAX_RECOMMENDATION_LENGTH } from '../recommendation-adoption.js'
import { remoteValue } from './remote-result.js'
import { newRecommendationOperationId, recordRecommendationClientQA, type FeaturePreference, type RecommendationSettingsClient } from './recommendation-setting.js'

interface RecommendationEditorProps {
  readonly session: { readonly sessionId: string; readonly running: boolean; readonly awaitingFirstTurn: boolean;
    readonly pendingSubmissions: readonly unknown[]; readonly removed: boolean }
  readonly input: { readonly draft: string; readonly attachmentIds: readonly unknown[]; readonly occurrences: readonly unknown[];
    readonly phase: string; readonly queue: readonly unknown[]; readonly draftRev: number }
  readonly inputActions: {
    captureInsertion(): { start: number; end: number; draftRev: number }
    insertText(text: string, span: { start: number; end: number; draftRev: number }): boolean
  }
  readonly remote: RecommendationSettingsClient
  readonly preference?: FeaturePreference
  readonly qa?: boolean
}
export interface RecommendationDockProps extends Pick<RecommendationEditorProps, 'inputActions' | 'remote' | 'preference' | 'qa'> {
  useSession<T>(select: (value: RecommendationEditorProps['session']) => T): T
  useInput<T>(select: (value: RecommendationEditorProps['input']) => T): T
}

interface ViewLease { readonly sessionId: string; readonly viewId: string }
type Offer = NonNullable<RecommendationView['offer']>
interface Feedback { readonly offerId: string; readonly text: string; readonly expiredAt?: number }

function focused(): boolean { return document.visibilityState === 'visible' && document.hasFocus() }

async function read(remote: RecommendationSettingsClient, lease: ViewLease, action: 'view' | 'leave' | 'validate',
  offerId?: string): Promise<RecommendationView> {
  const result = remoteValue(await remote.request(JSON.stringify({ protocolVersion: 1, action, ...lease, ...(offerId ? { offerId } : {}) })))
  if (result.status !== 200 || result.body.length > 4096) throw Error('recommendation_view_unavailable')
  const value = JSON.parse(result.body) as RecommendationView & { protocolVersion?: number }
  if (value.protocolVersion !== 1 || value.sessionId !== lease.sessionId) throw Error('recommendation_view_scope')
  const offer = value.offer
  if (offer !== undefined && (typeof offer.id !== 'string' || typeof offer.text !== 'string' || offer.text.length > MAX_RECOMMENDATION_LENGTH
    || !offer.text.trim())) throw Error('recommendation_view_invalid')
  return value
}

const editorSelector = '[role="textbox"][contenteditable="true"][data-phase="plain"]'
const busySelector = '[data-composer-composing], [aria-expanded="true"], [role="menu"], [role="listbox"]'

export function plainRecommendationTab(event: KeyboardEvent): boolean {
  return event.key === 'Tab' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
    && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
}

// The slot belongs to the composer. Only style its visible hint and the placeholder it replaces.
const hintStyle = `
[data-composer-card]:has([data-dshos-suggestion]) [data-composer-placeholder] {visibility:hidden}
[data-dshos-suggestion] {position:absolute;z-index:1;top:12px;left:14px;right:12px;display:flex;
  align-items:baseline;gap:8px;pointer-events:none;color:var(--dsw-alias-label-caption,GrayText);line-height:inherit}
[data-dshos-suggestion] span {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-dshos-suggestion-expanded] span {white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;max-block-size:7em;pointer-events:auto}
[data-composer-card]:has([data-dshos-suggestion-expanded]):not(:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])))
  [role="textbox"][contenteditable="true"] {min-block-size:8em}
[data-dshos-suggestion] button {margin-left:auto;flex:none;pointer-events:auto;font:inherit;font-size:.85em;
  color:inherit;border:0;background:transparent;padding:0 3px;cursor:pointer}
[data-composer-card]:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])) [data-dshos-suggestion] {display:none}
[data-composer-card]:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])) [data-composer-placeholder] {visibility:revert}
[data-composer-card]:has([data-composer-composing]) [data-composer-placeholder] {visibility:hidden}
`

const STATUS: Partial<Record<RecommendationView['status'], string>> = {
  unsupported: '当前模型暂不支持推荐', account: '电脑账号暂不可用于推荐',
  limit: '今日推荐次数已用完', unavailable: '推荐暂不可用',
}

export function RecommendationDock({ useSession, useInput, inputActions, remote, preference, qa }: RecommendationDockProps): JSX.Element | null {
  const session = useSession(value => value)
  const input = useInput(value => value)
  if (!session || !input || typeof session.sessionId !== 'string' || typeof input.draft !== 'string'
    || !Array.isArray(session.pendingSubmissions) || !Array.isArray(input.attachmentIds)
    || !Array.isArray(input.occurrences) || !Array.isArray(input.queue) || !Number.isSafeInteger(input.draftRev)
    || typeof inputActions?.captureInsertion !== 'function' || typeof inputActions.insertText !== 'function') return null
  return <CurrentRecommendationDock key={session.sessionId} session={session} input={input} inputActions={inputActions} remote={remote} preference={preference} qa={qa} />
}

function CurrentRecommendationDock({ session, input, inputActions, remote, preference, qa }: RecommendationEditorProps): JSX.Element | null {
  const [focus, setFocus] = useState(focused)
  const [value, setValue] = useState<RecommendationView>()
  const [feedback, setFeedback] = useState<Feedback>()
  const [adopted, setAdopted] = useState<string>()
  const [editor, setEditor] = useState<HTMLElement | null>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const lastAttempt = useRef<number>()
  const recorded = useRef(new Set<string>())
  const qaEnabled = useRef(qa)
  qaEnabled.current = qa
  const report = useCallback((state: RecommendationClientState, attempt?: number) => {
    if (!qaEnabled.current) return
    const key = `${attempt ?? 0}:${state}`
    if (recorded.current.has(key) || recorded.current.size >= 60) return
    recorded.current.add(key)
    recordRecommendationClientQA(remote, state, attempt)
  }, [remote])
  const pending = useRef<object>()
  const lease = useRef<ViewLease>()
  const invalidation = useRef(0)
  const eligible = focus && (!preference || !!preference.snapshot()) && !session.removed && !session.awaitingFirstTurn && session.pendingSubmissions.length === 0
    && input.phase === 'plain' && input.draft.length === 0 && input.attachmentIds.length === 0 && input.occurrences.length === 0
    && input.queue.length === 0
  const ready = eligible && !session.running
  const live = useRef({ ready, value, inputActions, draftRev: input.draftRev })
  live.current = { ready, value, inputActions, draftRev: input.draftRev }

  useEffect(() => {
    const change = () => setFocus(focused())
    window.addEventListener('focus', change)
    window.addEventListener('blur', change)
    document.addEventListener('visibilitychange', change)
    return () => {
      window.removeEventListener('focus', change)
      window.removeEventListener('blur', change)
      document.removeEventListener('visibilitychange', change)
    }
  }, [])

  useEffect(() => {
    setValue(undefined)
    setFeedback(undefined)
    pending.current = undefined
    if (!eligible || !session.sessionId) { report(focused() ? 'input-state' : 'background', lastAttempt.current); return }
    const card = anchor.current?.closest<HTMLElement>('[data-composer-card]')
    if (!card) { report('editor-missing', lastAttempt.current); return }
    let composingEditor: Element | null = null
    let observedEditor: HTMLElement | null = null
    let inFlight: ViewLease | undefined
    let expires: number | undefined
    const available = () => {
      const editor = card.querySelector<HTMLElement>(editorSelector)
      if (editor !== observedEditor) {
        observedEditor = editor
        pending.current = undefined
        setEditor(editor)
      }
      return focused() && card.isConnected && !!editor && editor !== composingEditor && !card.querySelector(busySelector)
        && editor.getAttribute('aria-disabled') !== 'true' && !editor.textContent
    }
    const blockedEditor = () => !focused() ? 'background' : !observedEditor ? 'editor-missing' : 'editor-blocked'
    const leave = () => {
      const previous = lease.current
      lease.current = undefined
      pending.current = undefined
      window.clearTimeout(expires)
      if (previous) void read(remote, previous, 'leave').catch(() => {})
    }
    const refresh = async () => {
      if (!available()) {
        report(blockedEditor(), lastAttempt.current)
        if (lease.current) { leave(); setValue(undefined) }
        return
      }
      const next = lease.current ?? { sessionId: session.sessionId, viewId: newRecommendationOperationId() }
      lease.current = next
      if (inFlight === next) return
      inFlight = next
      const refreshGeneration = invalidation.current
      try {
        const reply = await read(remote, next, 'view')
        const attempt = Number.isSafeInteger(reply.qaAttempt) && reply.qaAttempt! > 0 ? reply.qaAttempt : undefined
        if (reply.offer) report('received', attempt)
        else if (attempt !== undefined && reply.status !== 'generating') report('no-offer', attempt)
        if (lease.current === next && available()) {
          lastAttempt.current = attempt
          setValue(reply)
          if (reply.offer) {
            setFeedback(previous => previous && previous.expiredAt === refreshGeneration && previous.offerId === reply.offer?.id
              ? undefined : previous)
          }
          window.clearTimeout(expires)
          expires = window.setTimeout(() => { if (lease.current === next) setValue(undefined) }, 5500)
        } else if (reply.offer) report(lease.current === next ? blockedEditor() : 'stale-view', attempt)
      } catch {
        report('view-error', lastAttempt.current)
        if (lease.current === next) setValue(undefined)
      }
      finally { if (inFlight === next) inFlight = undefined }
    }
    const sync = () => { if (available() !== Boolean(lease.current)) void refresh() }
    const startComposition = (event: CompositionEvent) => {
      const editor = card.querySelector<HTMLElement>(editorSelector)
      if (editor && event.target === editor) { composingEditor = editor; sync() }
    }
    const endComposition = () => { composingEditor = null; sync() }
    card.addEventListener('compositionstart', startComposition, true)
    card.addEventListener('compositionend', endComposition, true)
    const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(sync)
    observer?.observe(card, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-composer-composing','data-phase','aria-disabled','aria-expanded','role'] })
    void refresh()
    const timer = window.setInterval(refresh, 4000)
    return () => {
      observer?.disconnect()
      card.removeEventListener('compositionstart', startComposition, true)
      card.removeEventListener('compositionend', endComposition, true)
      window.clearInterval(timer)
      leave()
    }
  }, [eligible, remote, session.sessionId, inputActions, report])

  const suggestion = ready && value?.sessionId === session.sessionId ? value.offer : undefined
  const notice = feedback && feedback.offerId === suggestion?.id ? feedback : undefined
  const offer = notice?.expiredAt !== undefined || suggestion?.id === adopted ? undefined : suggestion
  const status = ready && value?.sessionId === session.sessionId ? STATUS[value.status] : undefined
  useEffect(() => {
    if (!qa || !value?.offer) return
    const attempt = value.qaAttempt
    if (!ready) { report(session.running ? 'turn-running' : focused() ? 'input-state' : 'background', attempt); return }
    if (!offer) return
    const frame = window.requestAnimationFrame(() => {
      const node = anchor.current?.querySelector<HTMLElement>('[data-dshos-suggestion]')
      const rect = node?.getBoundingClientRect()
      const visible = node && rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
        rect.top < window.innerHeight && rect.left < window.innerWidth &&
        (node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? getComputedStyle(node).visibility === 'visible')
      report(visible ? 'rendered' : 'render-hidden', attempt)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [offer, qa, ready, report, session.running, value])
  const activate = useRef<() => boolean>(() => false)
  useEffect(() => {
    const card = anchor.current?.closest<HTMLElement>('[data-composer-card]')
    const currentLease = lease.current
    if (!card || !editor || card.querySelector(editorSelector) !== editor || !offer || !currentLease) return
    const {id, text} = offer
    const preferenceAtOffer = preference?.snapshot()
    const revision = input.draftRev
    let composing = false, compositionEnded = 0
    const cancel = () => { pending.current = undefined }
    const start = () => { composing = true; cancel() }
    const end = () => { composing = false; compositionEnded = Date.now() }
    const current = () => lease.current === currentLease && live.current.ready && live.current.inputActions === inputActions
      && live.current.draftRev === revision && live.current.value?.offer?.id === id && live.current.value.offer.text === text
      && focused() && (!preference || !!preferenceAtOffer && preference.snapshot() === preferenceAtOffer)
      && !composing && Date.now() - compositionEnded > 10
      && card.isConnected && card.querySelector(editorSelector) === editor && !card.querySelector(busySelector)
      && !editor.textContent && editor.getAttribute('aria-disabled') !== 'true'
    const accept = () => {
      if (pending.current || !current()) return false
      const span = inputActions.captureInsertion()
      if (span.draftRev !== revision || span.start !== 0 || span.end !== 0) return false
      const attempt = {}
      const focusAtClick = document.activeElement
      pending.current = attempt
      void (async () => {
        try {
          const confirmed = (await read(remote, currentLease, 'validate', id)).offer
          if (pending.current !== attempt || document.activeElement !== focusAtClick || !current()) return
          if (confirmed?.id !== id || confirmed.text !== text) {
            setFeedback({offerId:id, text:'这条推荐已失效', expiredAt:++invalidation.current})
          } else if (inputActions.insertText(text, span)) {
            setAdopted(id)
          }
        } catch {
          if (pending.current === attempt && current()) setFeedback({offerId:id, text:'暂时无法核对推荐，请重试'})
        } finally { if (pending.current === attempt) cancel() }
      })()
      return true
    }
    const key = (event: KeyboardEvent) => {
      // Bubble after the editor: its own menu and IME have first refusal.
      if (event.target === editor && document.activeElement === editor && plainRecommendationTab(event) && accept()) event.preventDefault()
    }
    activate.current = accept
    card.addEventListener('keydown', key)
    card.addEventListener('focusout', cancel)
    document.addEventListener('focusin', cancel, true)
    editor.addEventListener('compositionstart', start)
    editor.addEventListener('compositionend', end)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      activate.current = () => false
      card.removeEventListener('keydown', key)
      card.removeEventListener('focusout', cancel)
      document.removeEventListener('focusin', cancel, true)
      editor.removeEventListener('compositionstart', start)
      editor.removeEventListener('compositionend', end)
      window.removeEventListener('blur', cancel)
    }
  }, [editor, offer?.id, offer?.text, input.draftRev, inputActions, remote])
  if (!offer && !notice && !status) return <div ref={anchor} hidden />
  return <div ref={anchor} aria-label="推荐下一句">
    <style>{hintStyle}</style>
    {offer && <div data-dshos-suggestion="" data-dshos-suggestion-expanded={offer.text.includes('\n') || offer.text.length > 110 ? '' : undefined} title={offer.text}>
      <span>{offer.text}</span>
      <button type="button" aria-label="使用推荐（Tab）" onMouseDown={event => event.preventDefault()}
        onClick={() => activate.current()}>Tab 采纳</button>
    </div>}
    {(notice || status) && <span role="status" style={{position:'absolute',bottom:4,color:'var(--dsw-alias-label-caption)'}}>
      {notice?.text ?? status}</span>}
  </div>
}
