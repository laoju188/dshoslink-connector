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

function accountRefreshId(view: RecommendationView): string | undefined {
  if (view.status !== 'account' || view.accountRecovery !== 'refresh' || view.offer || !('refreshId' in view)) return
  const id = view.refreshId
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)
    ? id : undefined
}

async function read(remote: RecommendationSettingsClient, lease: ViewLease,
  ...[action, id]: ['view' | 'leave'] | ['validate' | 'refresh-account', string]): Promise<RecommendationView> {
  const field = action === 'validate' ? { offerId: id } : action === 'refresh-account' ? { refreshId: id } : {}
  const result = remoteValue(await remote.request(JSON.stringify({ protocolVersion: 1, action, ...lease, ...field })))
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

// InputBar's first child is a zero-height overlay. Flow the preview after any notice.
// The empty editor already reserves a line, 4px top padding and the 12px card gap.
const hintStyle = `
[data-composer-card]:not(:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])))
  > [data-composer-overlay]:has([data-dshos-recommendation-status]) {position:relative;height:auto;min-width:0;flex:none}
[data-composer-card]:not(:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])))
  > [data-composer-overlay]:has([data-dshos-suggestion]) {position:relative;height:auto;min-width:0;flex:none;
  margin-block-end:calc(-1lh - 16px)}
[data-dshos-recommendation-status] {display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;padding:0 14px;white-space:normal;overflow-wrap:anywhere;
  font-size:.9em;line-height:1.5;color:var(--dsw-alias-label-caption,GrayText)}
[data-dshos-recommendation-status] button {pointer-events:auto;cursor:pointer;font:inherit;white-space:normal;
  overflow-wrap:anywhere;max-width:100%;background:none;border:0;padding:2px 0;text-decoration:underline;
  color:var(--dsw-alias-state-business-primary,LinkText)}
[data-dshos-recommendation-status] button:focus-visible {outline:2px solid currentColor;outline-offset:2px}
[data-composer-card]:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])) [data-dshos-recommendation-status] {display:none}
[data-dshos-recommendation-status] + [data-dshos-suggestion] {margin-block-start:12px}
[data-composer-card]:has([data-dshos-suggestion]) [data-composer-placeholder] {visibility:hidden}
[data-dshos-suggestion] {position:relative;z-index:1;margin:0 12px 0 14px;padding-top:4px;display:flex;
  align-items:flex-start;gap:8px;pointer-events:none;color:var(--dsw-alias-label-caption,GrayText);line-height:inherit}
[data-dshos-suggestion] span {min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;
  max-block-size:5lh;pointer-events:auto}
[data-dshos-suggestion] button {margin-left:auto;flex:none;pointer-events:auto;font:inherit;font-size:.85em;
  color:inherit;border:0;background:transparent;padding:0 3px;cursor:pointer}
[data-composer-card]:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])) [data-dshos-suggestion] {display:none}
[data-composer-card]:has(:is(${busySelector},[role="textbox"][aria-disabled="true"])) [data-composer-placeholder] {visibility:revert}
[data-composer-card]:has([data-composer-composing]) [data-composer-placeholder] {visibility:hidden}
`

const STATUS: Partial<Record<RecommendationView['status'], string>> = {
  unsupported: '当前模型暂不支持推荐', account: '暂未获取到 DSH 账号信息，请在设置中查看「账号与余额」',
  limit: '今日推荐次数已用完', unavailable: '推荐暂不可用',
}

function accountMessage(recovery: RecommendationView['accountRecovery']): string | undefined {
  switch (recovery) {
    case 'refresh': return '暂未获取 DSH 账号资料，推荐已暂停'
    case 'pending': return '正在核对 DSH 账号资料…'
    case 'cooldown': return '账号资料仍不可用。可稍后刷新，或在「设置 → 账号与余额」重新登录原账号'
    case 'signed-out': return '请在设置的「账号与余额」中登录 DSH'
    default: return STATUS.account
  }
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
  const [refreshFailed, setRefreshFailed] = useState(false)
  const recover = useRef<(source: RecommendationView, button: HTMLButtonElement) => void>()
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
    const preferenceAtOpen = preference?.snapshot()
    const consumed = new Set<string>()
    let inFlight: { lease: ViewLease } | undefined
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
      consumed.clear()
      recover.current = undefined
      inFlight = undefined
      lease.current = undefined
      pending.current = undefined
      window.clearTimeout(expires)
      if (previous) void read(remote, previous, 'leave').catch(() => {})
    }
    const refresh = async (manual?: { refreshId: string; lease: ViewLease; editor: HTMLElement; draftRev: number }) => {
      if (manual && (lease.current !== manual.lease || consumed.has(manual.refreshId))) return
      if (!available()) {
        report(blockedEditor(), lastAttempt.current)
        if (lease.current) { leave(); setValue(undefined) }
        return
      }
      const next = lease.current ?? { sessionId: session.sessionId, viewId: newRecommendationOperationId() }
      lease.current = next
      if (inFlight?.lease === next && !manual) return
      // An explicit click supersedes an earlier poll. Its reply must not be undone by that poll.
      const request = { lease: next }
      inFlight = request
      const failed = () => {
        if (inFlight !== request || lease.current !== next) return
        recover.current = undefined
        inFlight = undefined
        if (manual) setRefreshFailed(true)
        else setValue(undefined)
      }
      if (manual) {
        // Even a missing response may mean the host has consumed this one-time offer.
        consumed.add(manual.refreshId)
        recover.current = undefined
        setValue({ sessionId: next.sessionId, status: 'account', accountRecovery: 'pending' })
        window.clearTimeout(expires)
        expires = window.setTimeout(failed, 5500)
      }
      const refreshGeneration = invalidation.current
      try {
        const reply = manual ? await read(remote, next, 'refresh-account', manual.refreshId) : await read(remote, next, 'view')
        if (inFlight !== request) return
        const attempt = Number.isSafeInteger(reply.qaAttempt) && reply.qaAttempt! > 0 ? reply.qaAttempt : undefined
        if (reply.offer) report('received', attempt)
        else if (attempt !== undefined && reply.status !== 'generating') report('no-offer', attempt)
        if (lease.current === next && available()) {
          if (manual && (!live.current.ready || preference?.snapshot() !== preferenceAtOpen
            || observedEditor !== manual.editor || live.current.draftRev !== manual.draftRev)) {
            setValue(undefined)
            return
          }
          lastAttempt.current = attempt
          setRefreshFailed(false)
          const refreshId = accountRefreshId(reply)
          setValue(refreshId && consumed.has(refreshId) ? { sessionId: next.sessionId, status: 'account' } : reply)
          const target = observedEditor
          const draftRev = live.current.draftRev
          recover.current = refreshId && !consumed.has(refreshId)
            ? (source, button) => {
              if (source !== reply || lease.current !== next || live.current.value !== reply || !live.current.ready
                || preference?.snapshot() !== preferenceAtOpen || !available() || !target || observedEditor !== target
                || live.current.draftRev !== draftRev || target.checkVisibility?.({ checkVisibilityCSS: true }) === false
                || !button.isConnected || !button.getClientRects().length
                || button.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return
              void refresh({ refreshId, lease: next, editor: target, draftRev })
              if (document.activeElement === button) target.focus({ preventScroll: true })
            } : undefined
          if (reply.offer) {
            setFeedback(previous => previous && previous.expiredAt === refreshGeneration && previous.offerId === reply.offer?.id
              ? undefined : previous)
          }
          window.clearTimeout(expires)
          expires = window.setTimeout(() => {
            if (lease.current === next) { recover.current = undefined; setValue(undefined) }
          }, 5500)
        } else if (reply.offer) report(lease.current === next ? blockedEditor() : 'stale-view', attempt)
      } catch {
        if (inFlight !== request) return
        report('view-error', lastAttempt.current)
        failed()
      }
      finally { if (inFlight === request) inFlight = undefined }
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
    const timer = window.setInterval(() => refresh(), 4000)
    return () => {
      observer?.disconnect()
      card.removeEventListener('compositionstart', startComposition, true)
      card.removeEventListener('compositionend', endComposition, true)
      window.clearInterval(timer)
      leave()
    }
  }, [eligible, remote, session.sessionId, inputActions, preference, report])

  const suggestion = ready && value?.sessionId === session.sessionId ? value.offer : undefined
  const notice = feedback && feedback.offerId === suggestion?.id ? feedback : undefined
  const offer = notice?.expiredAt !== undefined || suggestion?.id === adopted ? undefined : suggestion
  const current = ready && value?.sessionId === session.sessionId ? value : undefined
  const account = current?.status === 'account' && !current.offer ? current : undefined
  const refreshId = account && accountRefreshId(account)
  const recovery = account?.accountRecovery === 'refresh' && !refreshId ? undefined : account?.accountRecovery
  const status = account ? (refreshFailed ? '暂时无法核对账号资料，请稍后重试' : accountMessage(recovery))
    : current && STATUS[current.status]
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
  const focusPreview = useRef<(offerId: string, body: string) => void>()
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
    // The host ignores clicks inside its overlay. Restore focus after a text
    // click, without cancelling native scrolling or accepting the suggestion.
    focusPreview.current = (offerId, body) => {
      if (offerId === id && body === text && current() && document.activeElement !== editor) {
        editor.focus({ preventScroll: true })
      }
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
      focusPreview.current = undefined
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
    {(notice || status) && <div data-dshos-recommendation-status="">
      <span role="status">{notice?.text ?? status}</span>
      {!refreshFailed && account && refreshId && <button key={refreshId} type="button"
        title="仅刷新资料，不发送消息。若仍不可用，可在「设置 → 账号与余额」重新登录原账号" onMouseDown={event => event.preventDefault()}
        onClick={event => recover.current?.(account, event.currentTarget)}>刷新账号资料</button>}
    </div>}
    {offer && <div data-dshos-suggestion="" title={offer.text}>
      <span onClick={event => {
        if (event.button === 0 && !event.defaultPrevented) focusPreview.current?.(offer.id, offer.text)
      }}>{offer.text}</span>
      <button type="button" aria-label="使用推荐（Tab）" onMouseDown={event => event.preventDefault()}
        onClick={() => activate.current()}>Tab 采纳</button>
    </div>}
  </div>
}
