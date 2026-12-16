import { closeSync, lstatSync, openSync, realpathSync, writeSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { recommendationClientStates, type RecommendationClientState, type RecommendationFlowObservation,
  type RecommendationStreamObservation } from './recommendation-observation.js'

const MAX_ATTEMPTS = 12
const MAX_ROWS = 160
const LIFETIME_MS = 30 * 60_000

/** Only the explicitly launched local QA process can open a fresh file. */
export class RecommendationRuntimeDiagnostics {
  private readonly expires = performance.now() + LIFETIME_MS
  private readonly timer = setTimeout(() => this.close(), LIFETIME_MS).unref()
  private attempts = 0
  private rows = 0
  private closed = false

  static open(): RecommendationRuntimeDiagnostics | undefined {
    const directory = process.env.DSHOS_LINK_RECOMMENDATION_QA_DIRECTORY
    if (!directory || !isAbsolute(directory) || !/^dshos-rec-qa-[a-z0-9-]+$/i.test(basename(directory))) return
    try {
      if (!lstatSync(directory).isDirectory()) return
      const local = realpathSync(directory)
      if (basename(local) !== basename(directory)) return
      const recorder = new RecommendationRuntimeDiagnostics(openSync(join(local, 'recommendation.jsonl'), 'wx', 0o600))
      recorder.write({ stage: 'host-ready', schema: 3 })
      return recorder.enabled ? recorder : undefined
    } catch { return undefined }
  }

  private constructor(private readonly descriptor: number) {}

  get enabled(): boolean { return !this.closed && this.rows < MAX_ROWS && performance.now() < this.expires }

  identity(result: 'signed-out' | 'watch-error' | 'refresh' | 'profile-ready' | 'profile-unavailable' | 'ready' | 'missing' | 'read-error'): void {
    this.write({ stage: 'identity', result })
  }

  begin(): number | undefined {
    if (this.enabled && this.attempts < MAX_ATTEMPTS) return ++this.attempts
  }

  flow(attempt: number, result: RecommendationFlowObservation): void { this.write({ stage: 'flow', attempt, result }) }

  stream(attempt: number, event: RecommendationStreamObservation): void {
    const { source, fallback, selectedTurnOffsets, inputBytes, systemBytes, result, finish, hasText, effortPolicy, effectiveEffort,
      format, invalidReason, qualityReason, legacyRule, inspectedEvents, availableReferenceCount, userExcerptCount, referenceCount } = event
    this.write({ stage: 'stream', attempt, source, fallback, selectedTurnOffsets, inputBytes, systemBytes,
      result, finish, hasText, effortPolicy, effectiveEffort, availableReferenceCount, userExcerptCount,
      ...(referenceCount === undefined ? {} : { referenceCount }), ...(format ? { format } : {}),
      ...(inspectedEvents === undefined ? {} : { inspectedEvents }), ...(legacyRule ? { legacyRule } : {}),
      ...(invalidReason ? { invalidReason } : {}), ...(qualityReason ? { qualityReason } : {}) })
  }

  client(body: string): boolean {
    if (!this.enabled || typeof body !== 'string' || body.length > 132 || !body.includes('"action":"recommendation-qa"')) return false
    try {
      const { protocolVersion, action, state, attempt } = JSON.parse(body)
      if (protocolVersion !== 1 || action !== 'recommendation-qa' || !recommendationClientStates.includes(state) ||
        (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > this.attempts)) ||
        body !== JSON.stringify({ protocolVersion, action, state, ...(attempt === undefined ? {} : { attempt }) })) return false
      this.write({ stage: 'client', result: state as RecommendationClientState, ...(attempt === undefined ? {} : { attempt }) })
      return true
    } catch { return false }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    try { closeSync(this.descriptor) } catch { /* Diagnostic disposal never affects the plugin. */ }
  }

  private write(event: object): void {
    if (!this.enabled) return
    try {
      writeSync(this.descriptor, JSON.stringify(event) + '\n')
      if (++this.rows === MAX_ROWS) this.close()
    } catch { this.close() }
  }
}
