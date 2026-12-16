import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, realpath } from 'node:fs/promises'
import { registrationPath } from './dsh-registration-storage.js'
import type { DshQueueIdentityLease } from './dsh-message-queue-identity.js'
import type { PairingV1HttpRequest, PairingV1HttpResponse } from './pairing-backend.js'
import type { ArtifactBindingAuthorizer } from './session-artifact-read.js'
import { RecommendationBudget, type RecommendationSettingChange, type RecommendationSettingReceipt,
  type RecommendationSettings } from './recommendation-budget.js'
import { RecommendationFlow } from './recommendation-flow.js'
import { HostRecommendation, type RecommendationViewRequest } from './recommendation-host.js'
import { RecommendationRuntimeDiagnostics } from './recommendation-runtime-diagnostics.js'
import { validTaskOperationId } from './session-task-receipts.js'

export const RECOMMENDATION_SETTINGS_PATH = '/dshos/v1/recommendation-settings'
export const RECOMMENDATION_SETTINGS_MAX_BYTES = 1024
const PHONE_OFFER_V1_RESPONSE_MAX_BYTES = 1024
const PHONE_OFFER_V2_RESPONSE_MAX_BYTES = 4096

export type FeatureSettingsRequest = { readonly action: 'get' }
  | { readonly action: 'receipt'; readonly scope: string; readonly operationId: string }
  | ({ readonly action: 'set'; readonly scope: string } & RecommendationSettingChange)
type Request = FeatureSettingsRequest | RecommendationViewRequest

export interface RecommendationSettingsResponse {
  readonly protocolVersion: 1
  readonly scope: string
  readonly generationAvailable: boolean
  readonly adoptionAvailable: boolean
  readonly settings: RecommendationSettings
  readonly receipt?: RecommendationSettingReceipt & { readonly operationId: string }
  readonly recentDesktopOperationId?: string
  readonly qa?: true
}

export interface SettingsAccess {
  readonly ownerScope: string
  readonly isCurrent: () => boolean
  readonly viewCurrent?: () => boolean
  readonly desktopRecovery?: boolean
}
export interface PhoneFeatureSettings {
  readonly profile: { handle(body: string, access: SettingsAccess): Promise<PairingV1HttpResponse> }
  loadIdentity(): Promise<Pick<DshQueueIdentityLease, 'identity' | 'assertCurrent'>>
}
export interface PhoneRecommendationSettings extends PhoneFeatureSettings {
  readonly profile: ProfileRecommendationSettings
}

const empty = (status: number): PairingV1HttpResponse => ({ status, body: '' })

function parse(body: string, mobile = false): Request | undefined {
  try {
    const input: unknown = JSON.parse(body)
    if (input === null || typeof input !== 'object' || Array.isArray(input) || JSON.stringify(input) !== body) return
    const value = input as Record<string, unknown>
    if (value.protocolVersion !== 1) return
    const count = Object.keys(value).length
    if (value.action === 'get' && count === 2) return { action: 'get' }
    if ((value.action === 'view' || value.action === 'leave' || value.action === 'validate' || (!mobile && value.action === 'refresh-account'))
      && typeof value.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 192
      && !/[\u0000-\u001f\u007f]/.test(value.sessionId)
      && typeof value.viewId === 'string' && validTaskOperationId(value.viewId)) {
      const version = mobile && value.action !== 'leave' && value.offerTextVersion === 2 ? { offerTextVersion: 2 as const } : undefined
      const key = { sessionId: value.sessionId, viewId: value.viewId, ...version }
      const viewFieldCount = version ? 5 : 4
      if (value.action === 'refresh-account') {
        if (count !== 5 || typeof value.refreshId !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.refreshId)) return
        return { action: 'refresh-account', ...key, refreshId: value.refreshId }
      }
      if (value.action === 'validate' && count === viewFieldCount + 1 && typeof value.offerId === 'string'
        && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.offerId)) {
        return { action: 'validate', ...key, offerId: value.offerId }
      }
      if (value.action !== 'validate' && count === viewFieldCount) return { action: value.action, ...key }
      return
    }
    if (typeof value.scope !== 'string' || !/^[a-f0-9]{64}$/.test(value.scope) ||
      typeof value.operationId !== 'string' || !validTaskOperationId(value.operationId)) return
    const key = { scope: value.scope, operationId: value.operationId }
    if (value.action === 'receipt' && count === 4) return { action: 'receipt', ...key }
    if (value.action === 'set' && count === 6 && typeof value.enabled === 'boolean' &&
      typeof value.expectedRevision === 'number' && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0) {
      return { action: 'set', ...key, enabled: value.enabled, expectedRevision: value.expectedRevision }
    }
  } catch { /* Malformed input cannot change any setting. */ }
}

export function parseFeatureSettingsRequest(body: string): FeatureSettingsRequest | undefined {
  const request = parse(body)
  if (request?.action === 'get' || request?.action === 'set' || request?.action === 'receipt') return request
}

export class ProfileRecommendationSettings {
  private closed = false
  private opening?: Promise<{ readonly budget: RecommendationBudget; readonly profileKey: string }>
  private budget?: RecommendationBudget
  private host?: HostRecommendation
  private readonly diagnostics?: RecommendationRuntimeDiagnostics

  constructor(private readonly directory: string, private readonly ctx?: Context) {
    this.diagnostics = ctx && RecommendationRuntimeDiagnostics.open()
  }

  requestLocalQA(body: string): boolean { return !this.closed && this.diagnostics?.client(body) === true }

  private readonly assertCurrent = (): void => {
    if (this.closed) throw Error('recommendation_settings_closed')
  }

  private async open(): Promise<{ readonly budget: RecommendationBudget; readonly profileKey: string }> {
    this.assertCurrent()
    await registrationPath(this.directory)
    this.assertCurrent()
    await mkdir(this.directory, { recursive: true })
    const profileKey = await realpath(this.directory)
    this.assertCurrent()
    const budget = await RecommendationBudget.open(this.directory, {
      timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone, assertOwner: this.assertCurrent,
    })
    if (this.closed) {
      budget.close()
      this.assertCurrent()
    }
    this.budget = budget
    this.syncHost(budget)
    return { budget, profileKey }
  }

  private settingsStore() {
    return this.opening ??= this.open().catch((error: unknown) => { this.opening = undefined; throw error })
  }

  private syncHost(budget: RecommendationBudget, enabled?: boolean): void {
    if (this.ctx && (enabled ?? budget.isEnabled())) {
      if (!this.host) {
        this.host = new HostRecommendation(this.ctx, this.diagnostics)
        this.host.attach(new RecommendationFlow(budget), budget)
      } else this.host.settingsChanged()
    } else {
      this.host?.close()
      this.host = undefined
    }
  }


  async handle(body: string, access: SettingsAccess): Promise<PairingV1HttpResponse> {
    const canDeliver = (): boolean => !this.closed && access.isCurrent()
    if (!canDeliver()) return empty(401)
    if (typeof body !== 'string' || Buffer.byteLength(body) > RECOMMENDATION_SETTINGS_MAX_BYTES) return empty(400)
    const mobile = !access.desktopRecovery
    const parsed = parse(body, mobile)
    if (!parsed) return empty(400)
    try {
      const { budget, profileKey } = await this.settingsStore()
      if (!canDeliver()) return empty(401)
      const scope = createHash('sha256').update(JSON.stringify([profileKey, access.ownerScope])).digest('hex')
      if (!('scope' in parsed) && parsed.action !== 'get') {
        if (!this.ctx) return empty(404)
        const view = this.host?.view(parsed, scope, () => !this.closed && (access.viewCurrent ?? access.isCurrent)(), mobile)
          ?? { sessionId: parsed.sessionId, status: budget.settings().enabled ? 'unavailable' : 'off' }
        const envelope = { protocolVersion: 1, scope,
          ...(mobile && (parsed.action === 'view' || parsed.offerTextVersion === 2) ? { offerTextVersion: 2 } : {}) }
        let response = JSON.stringify({ ...envelope, ...view })
        if (mobile && parsed.action !== 'leave') {
          const limit = parsed.offerTextVersion === 2 ? PHONE_OFFER_V2_RESPONSE_MAX_BYTES : PHONE_OFFER_V1_RESPONSE_MAX_BYTES
          if (Buffer.byteLength(response) > limit) {
            response = JSON.stringify({ ...envelope, sessionId: parsed.sessionId, status: 'unavailable' })
            if (Buffer.byteLength(response) > limit) return empty(canDeliver() ? 400 : 401)
          }
        }
        return canDeliver() ? { status: 200, contentType: 'application/json',
          body: response, canDeliver } : empty(401)
      }
      if (parsed.action !== 'get' && parsed.scope !== scope) return empty(401)
      const update = parsed.action === 'set' ? budget.updateSettingWithSnapshot(scope, parsed) : undefined
      if (update?.applied) this.syncHost(budget, update.settings?.enabled === true)
      else if (update?.pauseHost) this.syncHost(budget, false)
      const { settings, receipt, recentDesktopOperationId } = update
        ? { settings: update.settings ?? budget.settings(), receipt: update.receipt, recentDesktopOperationId: undefined }
        : budget.readSettingSnapshot(scope, parsed.action === 'receipt' ? parsed.operationId : undefined,
          parsed.action === 'get' && access.desktopRecovery)
      if (!canDeliver()) return empty(401)
      const generationAvailable = !!this.ctx && HostRecommendation.availableIn(this.ctx)
      const result: RecommendationSettingsResponse = { protocolVersion: 1, scope,
        generationAvailable, adoptionAvailable: generationAvailable && !access.desktopRecovery, settings,
        ...(access.desktopRecovery && this.diagnostics?.enabled ? { qa: true as const } : {}),
        ...(recentDesktopOperationId ? { recentDesktopOperationId } : {}),
        ...(receipt && parsed.action !== 'get' ? { receipt: { ...receipt, operationId: parsed.operationId } } : {}) }
      return { status: 200, contentType: 'application/json', body: JSON.stringify(result), canDeliver }
    } catch {
      return empty(canDeliver() ? 503 : 401)
    }
  }

  shortMobileWait(sessionId: string): boolean {
    return !this.closed && this.host?.shortMobileWait(sessionId) === true
  }

  close(): void {
    if (this.closed) return
    this.host?.close()
    this.closed = true
    this.budget?.close()
    this.diagnostics?.close()
  }
}

export async function phoneRecommendationSettings(request: PairingV1HttpRequest, authorizer: Partial<ArtifactBindingAuthorizer>,
  source: PhoneRecommendationSettings): Promise<PairingV1HttpResponse> {
  return phoneFeatureSettings(request, authorizer, source, RECOMMENDATION_SETTINGS_PATH)
}

export async function phoneFeatureSettings(request: PairingV1HttpRequest, authorizer: Partial<ArtifactBindingAuthorizer>,
  source: PhoneFeatureSettings, path: string): Promise<PairingV1HttpResponse> {
  if (request.path !== path || request.contentType !== 'application/json') return empty(400)
  if (request.method !== 'POST') return empty(405)
  if (request.body.byteLength > RECOMMENDATION_SETTINGS_MAX_BYTES) return empty(413)
  const { authorization, connectionGeneration, signal } = request
  if (signal?.aborted || typeof authorization !== 'string' || typeof connectionGeneration !== 'string') return empty(401)
  try {
    const initial = authorizer.authorizePairing?.(authorization, connectionGeneration)
    if (!initial) return empty(401)
    const { pairingId, mobilePublicKeyRaw } = initial
    const lease = await source.loadIdentity()
    const { accountBindingId, computerId } = lease.identity
    const viewCurrent = (): boolean => {
      if (lease.identity.pairingId !== pairingId) return false
      try {
        const current = authorizer.authorizePairing?.(authorization, connectionGeneration)
        if (current?.pairingId !== pairingId || current.mobilePublicKeyRaw !== mobilePublicKeyRaw) return false
        lease.assertCurrent()
        return true
      } catch { return false }
    }
    return await source.profile.handle(Buffer.from(request.body).toString('utf8'), {
      ownerScope: JSON.stringify(['phone', accountBindingId, computerId, pairingId]), viewCurrent,
      isCurrent: () => !signal?.aborted && viewCurrent(),
    })
  } catch {
    return empty(401)
  }
}
