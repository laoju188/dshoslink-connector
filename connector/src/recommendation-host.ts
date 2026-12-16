import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { hostServiceIdentity } from './artifact-session-authority.js'
import { readRuntimeDshVersion } from './runtime-version.js'
import { supportsGuardedSessions } from './connector-metadata.js'
import { LEGACY_PHONE_RECOMMENDATION_LENGTH, MAX_RECOMMENDATION_LENGTH, type RecommendationOrigin } from './recommendation-adoption.js'
import type { RecommendationBudget } from './recommendation-budget.js'
import { waitForRecommendation, type RecommendationFlow } from './recommendation-flow.js'
import { collectRecommendationText, currentOnlyHistory, readRecommendationHistory, recommendationRecord as object, visibleExchange,
  type RecommendationTurnText } from './recommendation-history.js'
import type { RecommendationFlowObservation } from './recommendation-observation.js'
import type { RecommendationRuntimeDiagnostics } from './recommendation-runtime-diagnostics.js'
import { prepareOfficialRecommendation, RECOMMENDATION_PROVIDER, type RecommendationLlm } from './recommendation-model.js'

export type RecommendationViewRequest = { readonly action: 'view' | 'leave' | 'validate' | 'refresh-account'; readonly sessionId: string;
  readonly viewId: string; readonly offerId?: string; readonly offerTextVersion?: 2; readonly refreshId?: string }
export interface RecommendationView {
  readonly status: 'off' | 'idle' | 'unavailable' | 'unsupported' | 'account' | 'limit' | 'generating'
  readonly sessionId: string
  readonly offer?: { readonly id: string; readonly text: string }
  readonly qaAttempt?: number
  readonly refreshId?: string
  readonly accountRecovery?: 'refresh' | 'pending' | 'cooldown' | 'signed-out'
}
interface Account {
  getDeviceIdentity(): Promise<{ userId?: string }>
  getProfile?(client: { version: string; locale: string; timezoneOffsetSeconds: number }): Promise<{ status?: string } | null>
  watch(signal: AbortSignal, includeIdentityChanges: boolean): AsyncIterable<{ type: string; state?: { status?: string } }>
}
interface AccountWatch {
  service: Account
  lifetime: AbortController
  started: number
  state?: string
  revision: number
  checked: boolean
  reading: boolean
  retryAt: number
  refreshedAt: number
  grants: Map<string, string>
}
interface LiveSession { readonly id: string; readonly header: { readonly createdAt: number; readonly origin?: string } }
interface Sessions { get(id: string): LiveSession | undefined }
interface Selection { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
interface Agents { get(id: string): { model: { current(): Selection | undefined } } | undefined }
interface Workspaces { list(): readonly { readonly id: string; readonly sessionIds: readonly string[] }[] }
interface Attention { readonly key: string; readonly sessionId: string; readonly current: () => boolean;
  readonly expires: number; readonly mobile: boolean; readonly offerTextVersion?: 2 }
interface Turn extends RecommendationTurnText {
  readonly session: LiveSession
  readonly startSeq: number
  readonly account: string
}
interface ResultOrigin {
  readonly origin: RecommendationOrigin
  readonly sessionCreatedAt: number
  readonly account: string
  readonly selection: Selection
  readonly audience: readonly string[]
  readonly qaAttempt?: number
}

const ATTENTION_MS = 12_000
const HISTORY_READ_MS = 750

export class HostRecommendation {
  private readonly lifetime = new AbortController()
  private readonly views = new Map<string, Attention>()
  private readonly departed = new Map<string, number>()
  private readonly turns = new Map<string, Turn>()
  private readonly origins = new Map<string, ResultOrigin>()
  private flow?: RecommendationFlow
  private budget?: RecommendationBudget
  private account?: string
  private watching?: AccountWatch
  private refreshing?: AccountWatch
  private watchFailure?: { service: unknown; retryAt: number }
  private expiry?: ReturnType<typeof setTimeout>
  private readonly listeners: (() => void)[]

  constructor(private readonly ctx: Context, private readonly diagnostics?: RecommendationRuntimeDiagnostics,
    private readonly version = readRuntimeDshVersion()) {
    const events = ctx as unknown as { on(name: string, callback: (...args: unknown[]) => void): () => void }
    this.listeners = [
      events.on('session/event', (session, event) => this.sessionEvent(session, event)),
      events.on('session/disposed', session => {
        const id = object(session)?.id
        if (typeof id === 'string') { this.invalidateSession(id); this.turns.delete(id) }
      }),
      events.on('deepseek-account/signed-out', () => this.resetAccount()),
      // Invalidate synchronously. Do not inspect the key or any stored credentials.
      events.on('credentials/record-updated', () => this.resetAccount()),
      events.on('internal/service', name => {
        if (name === 'deepseekAccount' || name === 'credentials' || name === 'llm') this.resetAccount()
      }),
    ]
  }

  attach(flow: RecommendationFlow, budget: RecommendationBudget): void {
    this.flow = flow
    this.budget = budget
  }

  get available(): boolean {
    return HostRecommendation.availableIn(this.ctx)
  }

  static availableIn(ctx: Context): boolean {
    return typeof ctx.get('llm') === 'object' && typeof ctx.get('agents') === 'object'
      && typeof ctx.get('deepseekAccount') === 'object'
  }

  settingsChanged(): void {
    this.watching?.grants.clear()
    this.origins.clear()
    this.turns.clear()
    this.flow?.invalidate()
  }

  view(request: RecommendationViewRequest, scope: string, valid: () => boolean, mobile: boolean): RecommendationView {
    const { sessionId, viewId, action, offerTextVersion } = request
    const key = JSON.stringify([scope, viewId])
    const reply = (status: RecommendationView['status'], qaAttempt?: number): RecommendationView => ({ sessionId, status,
      ...(qaAttempt === undefined ? {} : { qaAttempt }) })
    if (action === 'leave') {
      this.views.delete(key)
      this.watching?.grants.delete(key)
      if (this.departed.size < 128) this.departed.set(key, performance.now() + ATTENTION_MS)
      this.reconcile()
      return reply('idle')
    }
    if (!this.budget || !this.flow || !this.available || !valid()) return reply('unavailable')
    const settings = this.budget.settings()
    if (!this.budget.isEnabled()) return reply(settings.enabled ? 'unavailable' : 'off')
    const session = this.session(sessionId), selection = this.selection(sessionId)
    if (!session || !selection || this.workspace(sessionId) === undefined) return reply('unavailable')
    if (selection.provider !== RECOMMENDATION_PROVIDER) return reply('unsupported')
    if (!this.views.has(key) && this.views.size >= 32) this.reconcile()
    if (action === 'view' && !this.departed.has(key) && (this.views.has(key) || this.views.size < 32)) {
      if (!this.activeView(key, sessionId)) this.watching?.grants.delete(key)
      this.views.set(key, { key, sessionId, current: valid, expires: performance.now() + ATTENTION_MS, mobile, offerTextVersion })
      this.reconcile()
      if (this.activeView(key, sessionId)) this.observeAccount()
    }
    // A new subscription always yields its initial snapshot asynchronously. Do not flash a failure on first paint.
    if (!this.account && !this.watchFailure && this.watching && !this.watching.checked &&
        performance.now() - this.watching.started < 3000) return reply('idle')
    if (!this.account) {
      const watch = this.watching
      const view = this.views.get(key)
      if (mobile || !watch || !this.live(watch) || !view || view.mobile || !this.activeView(key, sessionId)) return reply('account')
      if (watch.state === 'signed-out') return { ...reply('account'), accountRecovery: 'signed-out' }
      if (watch.state !== 'credential-stored' || !supportsGuardedSessions(this.version)
        || typeof watch.service.getProfile !== 'function') return reply('account')
      if (action === 'refresh-account') {
        if (!request.refreshId || watch.grants.get(key) !== request.refreshId) return reply('account')
        watch.grants.clear()
        if (!this.refreshing && performance.now() - watch.refreshedAt >= 15_000) void this.refreshProfile(watch)
      }
      if (this.refreshing) return { ...reply('account'), accountRecovery: 'pending' }
      if (performance.now() - watch.refreshedAt < 15_000) return { ...reply('account'), accountRecovery: 'cooldown' }
      if (action !== 'view') return reply('account')
      const refreshId = watch.grants.get(key) ?? randomUUID()
      watch.grants.set(key, refreshId)
      return { ...reply('account'), accountRecovery: 'refresh', refreshId }
    }
    if (action === 'refresh-account') return reply('idle')
    const saved = this.origins.get(sessionId)
    const origin = saved && saved.audience.includes(key) && this.current(saved)
    const suggestion = origin && this.activeView(key, sessionId) ? this.flow.offer(origin) : undefined
    const qaAttempt = !mobile && origin && this.diagnostics?.enabled ? saved.qaAttempt : undefined
    const matchesView = !mobile || this.views.get(key)?.offerTextVersion === offerTextVersion
    if (suggestion && (action === 'view' || (suggestion.id === request.offerId && matchesView))) {
      if (mobile && suggestion.text.length > (offerTextVersion === 2 ? MAX_RECOMMENDATION_LENGTH : LEGACY_PHONE_RECOMMENDATION_LENGTH)) {
        return reply('unavailable')
      }
      // Released phones preserve Unicode line separators but reject ASCII line feeds.
      const text = mobile && offerTextVersion === undefined ? suggestion.text.replaceAll('\n', '\u2028') : suggestion.text
      return { ...reply('idle', qaAttempt), offer: { id: suggestion.id, text } }
    }
    return reply(this.flow.status(), qaAttempt)
  }

  shortMobileWait(sessionId: string): boolean {
    try {
      return this.budget?.isEnabled() === true && [...this.views.values()]
        .some(view => view.mobile && this.activeView(view.key, sessionId))
    } catch { return false }
  }

  close(): void {
    this.lifetime.abort()
    this.stopWatching()
    clearTimeout(this.expiry)
    this.views.clear()
    this.settingsChanged()
    for (const remove of this.listeners) remove()
  }

  private session(id: string): LiveSession | undefined {
    return (this.ctx.get('sessions') as Sessions | undefined)?.get(id)
  }

  private selection(id: string): Selection | undefined {
    return (this.ctx.get('agents') as Agents | undefined)?.get(id)?.model.current()
  }

  private workspace(id: string): string | undefined {
    const registry = this.ctx.get('workspaceRegistry') as Workspaces | undefined
    if (!registry) return
    let answer = ''
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(id)) continue
      if (answer || !workspace.id) return
      answer = workspace.id
    }
    return answer
  }

  private changeAccount(account: string | undefined): void {
    if (account === this.account) return
    this.account = account
    this.settingsChanged()
  }

  private resetAccount(): void {
    this.watchFailure = undefined
    this.stopWatching()
  }

  private stopWatching(): void {
    const watch = this.watching
    this.watching = undefined
    watch?.lifetime.abort()
    this.changeAccount(undefined)
  }

  private live(watch: AccountWatch): boolean {
    return this.watching === watch && !watch.lifetime.signal.aborted
      && hostServiceIdentity(this.ctx.get('deepseekAccount')) === hostServiceIdentity(watch.service)
  }

  private observeAccount(): void {
    if (this.lifetime.signal.aborted) return
    if (this.watching && this.live(this.watching)) {
      const watch = this.watching
      if (!this.account && !watch.reading && this.refreshing !== watch && watch.checked && watch.state !== 'signed-out'
        && performance.now() >= watch.retryAt) void this.readAccount(watch)
      return
    }
    this.stopWatching()
    const service = this.ctx.get('deepseekAccount') as Account | undefined
    if (!service || typeof service.watch !== 'function' || typeof service.getDeviceIdentity !== 'function') return
    if (this.watchFailure?.service !== hostServiceIdentity(service)) this.watchFailure = undefined
    if (this.watchFailure && performance.now() < this.watchFailure.retryAt) return
    const watch: AccountWatch = { service, lifetime: new AbortController(), started: performance.now(),
      revision: 0, checked: false, reading: false, retryAt: 0, refreshedAt: -Infinity, grants: new Map() }
    this.watching = watch
    void (async () => {
      try {
        for await (const change of service.watch(watch.lifetime.signal, true)) {
          if (!this.live(watch)) return
          this.watchFailure = undefined
          watch.state = change.state?.status
          if (change.type === 'credentials-changed' || watch.state === 'signed-out') {
            watch.grants.clear()
            watch.revision++
            watch.retryAt = 0
            watch.reading = false
            this.changeAccount(undefined)
          }
          if (watch.state === 'signed-out') {
            watch.checked = true
            this.diagnostics?.identity('signed-out')
          } else {
            // Keep receiving revocations even while an official profile read is pending.
            void this.readAccount(watch)
          }
        }
      } catch { if (this.watching === watch) this.diagnostics?.identity('watch-error') }
      finally {
        if (this.watching === watch) {
          this.watchFailure = { service: hostServiceIdentity(service), retryAt: performance.now() + 10_000 }
          this.stopWatching()
        }
      }
    })()
  }

  // Only a foreground desktop click may query the Platform. A profile request can
  // invalidate an expired login in DSH. Neither polling nor a phone request starts one.
  private async refreshProfile(watch: AccountWatch): Promise<void> {
    const revision = watch.revision
    this.refreshing = watch
    watch.refreshedAt = performance.now()
    try {
      this.diagnostics?.identity('refresh')
      const profile = await watch.service.getProfile!({ version: this.version,
        locale: Intl.DateTimeFormat().resolvedOptions().locale, timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 })
      this.diagnostics?.identity(profile?.status === 'ready' ? 'profile-ready' : 'profile-unavailable')
    } catch {
      this.diagnostics?.identity('profile-unavailable')
    } finally {
      // Success can also produce a newer identity snapshot. Never adopt a profile payload.
      if (this.refreshing === watch) this.refreshing = undefined
      if (this.live(watch) && watch.revision === revision) await this.readAccount(watch)
    }
  }

  private async readAccount(watch: AccountWatch): Promise<void> {
    const revision = ++watch.revision
    const current = () => revision === watch.revision && this.live(watch)
    watch.reading = true
    try {
      const identity = await watch.service.getDeviceIdentity()
      if (!current()) return
      const id = typeof identity.userId === 'string' && identity.userId.trim() ? identity.userId : undefined
      if (!watch.checked || id !== this.account) this.diagnostics?.identity(id ? 'ready' : 'missing')
      this.changeAccount(id)
    } catch {
      if (current()) {
        this.changeAccount(undefined)
        this.diagnostics?.identity('read-error')
      }
    } finally {
      if (current()) { watch.checked = true; watch.reading = false; watch.retryAt = performance.now() + 10_000 }
    }
  }

  private activeView(key: string, sessionId: string): boolean {
    const view = this.views.get(key)
    try { return !!view && view.sessionId === sessionId && performance.now() < view.expires && view.current() }
    catch { return false }
  }

  private current(saved: ResultOrigin): RecommendationOrigin | undefined {
    const { origin, selection, account, audience, sessionCreatedAt } = saved
    if (this.lifetime.signal.aborted || this.account !== account || this.origins.get(origin.sessionId) !== saved
      || this.session(origin.sessionId)?.header.createdAt !== sessionCreatedAt
      || !audience.some(key => this.activeView(key, origin.sessionId))) return
    const live = this.selection(origin.sessionId)
    if (live?.provider === selection.provider && live.model === selection.model && live.reasoningEffort === selection.reasoningEffort
      && this.workspace(origin.sessionId) === origin.workspaceId) return origin
  }

  private reconcile(): void {
    clearTimeout(this.expiry)
    let expiry = Infinity
    for (const [key, end] of this.departed) {
      if (end <= performance.now()) this.departed.delete(key)
      else expiry = Math.min(expiry, end)
    }
    for (const view of this.views.values()) {
      if (this.activeView(view.key, view.sessionId)) expiry = Math.min(expiry, view.expires)
      else { this.views.delete(view.key); this.watching?.grants.delete(view.key) }
    }
    for (const [sessionId, origin] of this.origins) {
      if (!this.current(origin)) this.invalidateSession(sessionId)
    }
    this.flow?.reconcile(id => this.origins.has(id))
    if (Number.isFinite(expiry)) this.expiry = setTimeout(() => this.reconcile(), Math.max(1, expiry - performance.now()))
  }

  private invalidateSession(id: string): void {
    this.origins.delete(id)
    this.flow?.invalidateSession(id)
  }

  private sessionEvent(rawSession: unknown, rawEvent: unknown): void {
    if (!this.budget || !this.flow || !this.account) return
    const event = object(rawEvent), data = object(event?.data)
    const session = rawSession as LiveSession | undefined
    if (!session || typeof session.id !== 'string' || !Number.isSafeInteger(session.header?.createdAt) ||
      session.header.origin === 'subagent' || !data) return
    const id = session.id
    const turn = this.turns.get(id)
    if (turn && turn.session.header.createdAt !== session.header.createdAt) this.turns.delete(id)
    switch (event?.type) {
      case 'turn/start':
        this.invalidateSession(id)
        if (typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn > 0 &&
          this.turns.size < 64 && this.budget.isEnabled()) {
          this.turns.set(id, { session, number: data.turn, startSeq: typeof event.seq === 'number' ? event.seq : -1,
            account: this.account, userMessages: 0 })
        }
        return
      case 'agent/inbox/spliced':
      case 'model/selection':
        this.invalidateSession(id)
        return
      case 'turn/end': {
        if (!turn || this.turns.get(id) !== turn || data.turn !== turn.number) return
        this.turns.delete(id)
        if (object(data.reason)?.kind === 'completed' && typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) {
          this.completed(turn, event.seq)
        }
        return
      }
      default:
        if (turn && this.turns.get(id) === turn) collectRecommendationText(turn, event?.type, data, event?.surfaceOp)
    }
  }

  private completed(turn: Turn, seq: number): void {
    const { session, account, startSeq } = turn
    const exchange = visibleExchange(turn)
    if (!this.flow || !this.budget || account !== this.account) return
    const diagnostics = this.diagnostics
    const qaAttempt = diagnostics?.begin()
    const observe = diagnostics && qaAttempt !== undefined ? (result: RecommendationFlowObservation) => diagnostics.flow(qaAttempt, result) : undefined
    if (!exchange) { observe?.('ineligible'); return }
    const sessionId = session.id, selection = this.selection(sessionId), workspaceId = this.workspace(sessionId)
    const llm = this.ctx.get('llm') as RecommendationLlm | undefined
    const accountService = this.watching?.service
    if (selection?.provider !== RECOMMENDATION_PROVIDER || workspaceId === undefined || !llm || !accountService) {
      observe?.('unavailable'); return
    }
    const audience = [...this.views.keys()].filter(key => this.activeView(key, sessionId))
    if (!audience.length) { observe?.('no-audience'); return }
    const origin: RecommendationOrigin = { ownerScope: 'official-profile', workspaceId, sessionId,
      turnId: JSON.stringify([session.header.createdAt, seq]), model: selection.model, settingsRevision: this.budget.settings().revision }
    const saved: ResultOrigin = { origin, account, selection, sessionCreatedAt: session.header.createdAt, audience, qaAttempt }
    this.origins.set(sessionId, saved)
    const current = (): RecommendationOrigin | undefined => hostServiceIdentity(this.ctx.get('llm')) === hostServiceIdentity(llm)
      && hostServiceIdentity(this.ctx.get('deepseekAccount')) === hostServiceIdentity(accountService) ? this.current(saved) : undefined
    void this.flow.fromCompletedTurn({ origin, userText: exchange.user, answerText: exchange.assistant }, current, async (task, signal) => {
      const historySignal = AbortSignal.any([signal, AbortSignal.timeout(HISTORY_READ_MS)])
      const history = await waitForRecommendation(
        readRecommendationHistory(this.ctx, sessionId, session.header.createdAt, startSeq, turn.number, historySignal, () => current() !== undefined),
        historySignal).catch(() => currentOnlyHistory(historySignal.aborted ? 'deadline' : 'live-unavailable'))
      if (signal.aborted || !current()) return
      const probe = diagnostics && qaAttempt !== undefined ? { history: history.observation, sink: {
        record: (value: Parameters<RecommendationRuntimeDiagnostics['stream']>[1]) => diagnostics.stream(qaAttempt, value),
      } } : undefined
      return prepareOfficialRecommendation(llm, async () => (await accountService.getDeviceIdentity()).userId === account,
        probe)({ ...task, recentTurns: history.exchanges }, signal)
    }, observe)
  }
}
