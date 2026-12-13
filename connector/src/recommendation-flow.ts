import { sameRecommendationOrigin, type Recommendation, type RecommendationOrigin } from './recommendation-adoption.js'
import type { RecommendationAttempt, RecommendationBudget, RecommendationEnd, RecommendationUsage } from './recommendation-budget.js'
import type { RecommendationExchange } from './recommendation-history.js'
import type { RecommendationFlowObservation } from './recommendation-observation.js'
import { LedgerPressure } from './feature-ledger-growth.js'

export interface CompletedTurn {
  readonly origin: RecommendationOrigin
  readonly userText: string
  readonly answerText: string
  readonly recentTurns?: readonly RecommendationExchange[]
}
export interface RecommendationOutcome {
  readonly terminal: boolean
  readonly text?: string
  readonly usage?: RecommendationUsage
}
export type PrepareRecommendation = (turn: CompletedTurn, signal: AbortSignal) =>
  Promise<((signal: AbortSignal) => Promise<RecommendationOutcome>) | undefined>

interface Task {
  readonly attempt: RecommendationAttempt
  readonly controller: AbortController
  readonly deadline: number
  readonly current: () => RecommendationOrigin | undefined
  readonly timer: ReturnType<typeof setTimeout>
  readonly observe?: (result: RecommendationFlowObservation) => void
}

export const RECOMMENDATION_DEADLINE_MS = 10_000

/** Local deadline, abort and result ownership for the single profile task. */
export class RecommendationFlow {
  private active?: Task
  private suggestion?: { readonly value: Recommendation; readonly expires: number }
  private storageFailed = false

  constructor(private readonly budget: RecommendationBudget, private readonly deadlineMs = RECOMMENDATION_DEADLINE_MS) {}

  status(): 'unavailable' | 'limit' | 'generating' | 'idle' {
    try {
      if (this.storageFailed) return 'unavailable'
      if (this.active) return 'generating'
      return this.budget.limitReached() ? 'limit' : 'idle'
    } catch { return 'unavailable' }
  }

  offer(origin: RecommendationOrigin): Recommendation | undefined {
    const suggestion = this.suggestion
    if (suggestion && performance.now() < suggestion.expires && !this.storageFailed
      && sameRecommendationOrigin(suggestion.value.origin, origin) && this.budget.allows(origin)) return suggestion.value
  }

  /** Call immediately after a settings, attention, identity or session change. */
  invalidate(): void {
    this.suggestion = undefined
    if (this.active) this.finish(this.active, 'cancelled')
  }

  invalidateSession(sessionId: string): void {
    if (this.suggestion?.value.origin.sessionId === sessionId) this.suggestion = undefined
    if (this.active?.attempt.origin.sessionId === sessionId) this.finish(this.active, 'cancelled')
  }

  reconcile(hasAudience: (sessionId: string) => boolean): void {
    if (this.suggestion && (!hasAudience(this.suggestion.value.origin.sessionId) || performance.now() >= this.suggestion.expires)) {
      this.suggestion = undefined
    }
    if (this.active && this.live(this.active) === undefined) this.finish(this.active, 'cancelled')
  }

  async fromCompletedTurn(turn: CompletedTurn, current: () => RecommendationOrigin | undefined,
    prepare: PrepareRecommendation, observe?: (result: RecommendationFlowObservation) => void): Promise<void> {
    const { origin, userText, answerText } = turn
    if (!origin.turnId || !userText.trim() || !answerText.trim() || userText.length + answerText.length > 4000 || this.storageFailed) {
      observe?.(this.storageFailed ? 'unavailable' : 'ineligible')
      return
    }
    let attempt: RecommendationAttempt | undefined
    try {
      const live = current()
      if (!live || !sameRecommendationOrigin(origin, live)) { observe?.('cancelled'); return }
      attempt = this.budget.prepare(origin)
    } catch (error) {
      // No attempt was admitted on pressure. A later new turn may try again.
      if (!(error instanceof LedgerPressure)) this.storageFailed = true
      observe?.('unavailable')
      return
    }
    if (!attempt) { observe?.('budget'); return }
    const controller = new AbortController()
    const task: Task = { attempt, controller, current, observe, deadline: performance.now() + this.deadlineMs,
      timer: setTimeout(() => this.finish(task, 'timeout'), this.deadlineMs) }
    this.active = task
    observe?.('preparing')
    let dispatched = false
    try {
      const run = await waitForRecommendation(prepare(turn, controller.signal), controller.signal)
      if (this.active !== task) return
      if (performance.now() >= task.deadline) return this.finish(task, 'timeout')
      const live = this.live(task)
      if (!live || !run) {
        if (live) observe?.('prepare-failed')
        return this.finish(task, live ? 'error' : 'cancelled')
      }
      try {
        if (!this.budget.start(attempt, live)) return this.finish(task, 'cancelled')
      } catch {
        this.storageFailed = true
        return this.finish(task, 'error')
      }
      // Starting the consumer below invokes the SDK stream and its first next()
      // in this same synchronous turn after the durable pre-call transaction.
      dispatched = true
      observe?.('streaming')
      const outcome = await waitForRecommendation(run(controller.signal), controller.signal)
      if (this.active !== task) return
      if (performance.now() >= task.deadline) return this.finish(task, 'timeout')
      const valid = this.live(task)
      this.finish(task, outcome.terminal ? 'complete' : 'error', outcome)
      if (valid && outcome.terminal && outcome.text && !this.storageFailed) {
        this.suggestion = { value: { origin, id: attempt.id, text: outcome.text }, expires: performance.now() + 600_000 }
        observe?.('offered')
      } else if (outcome.terminal) observe?.(valid ? 'no-offer' : 'cancelled')
    } catch {
      if (this.active === task) {
        if (!dispatched) observe?.('prepare-failed')
        this.finish(task, 'error')
      }
    }
  }

  private live(task: Task): RecommendationOrigin | undefined {
    if (this.active !== task || task.controller.signal.aborted || performance.now() >= task.deadline) return
    try {
      const current = task.current()
      if (current && sameRecommendationOrigin(current, task.attempt.origin) && this.budget.allows(current)) return current
    } catch { return undefined }
  }

  private finish(task: Task, reason: RecommendationEnd, outcome?: RecommendationOutcome): void {
    if (this.active !== task) return
    this.active = undefined
    clearTimeout(task.timer)
    if (reason !== 'complete') task.controller.abort()
    try {
      this.budget.end(task.attempt, reason, outcome?.terminal, outcome?.usage)
    } catch {
      this.storageFailed = true
    }
    if (reason === 'timeout' || reason === 'cancelled') task.observe?.(reason)
    if (reason === 'error') task.observe?.('failed')
  }
}

/** Handle late rejection even when the SDK does not settle on cancellation. */
export function waitForRecommendation<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { reject(signal.reason) }
    Promise.resolve(work).then(value => {
      signal.removeEventListener('abort', abort)
      resolve(value)
    }, (error: unknown) => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}
