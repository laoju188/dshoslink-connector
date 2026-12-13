import { decodeSessionTask, SESSION_TASK_PATH, SESSION_TASK_REQUEST_MAX_BYTES, SESSION_TASK_RESPONSE_MAX_BYTES,
  type TaskRequest, type TaskResponse } from './session-task-contract.js'
import type { ArtifactIdentityLease } from './artifact-session-authority.js'
import type { AutoReviewPairingAuthority, PairingAuthorizationBinding } from './pairing-auth.js'
import type { PairingV1HttpRequest, PairingV1HttpResponse } from './pairing-backend.js'
import type { ArtifactBindingAuthorizer } from './session-artifact-read.js'
import { decodeDesktopFeature, type DesktopFeatureRequest, type DesktopFeatureResult } from './desktop-feature-contract.js'

export interface SessionTaskSource {
  execute(request: TaskRequest, identity: ArtifactIdentityLease, admittedPrincipal: () => boolean,
    signal?: AbortSignal, resolveDesktopWorkspace?: boolean, stillPaired?: () => boolean): Promise<{
      response: TaskResponse
      canDeliver?: () => boolean
    }>
  desktop?(request: DesktopFeatureRequest, identity: ArtifactIdentityLease, admittedPrincipal: () => boolean,
    signal?: AbortSignal): Promise<{ response: DesktopFeatureResult; canDeliver?: () => boolean }>
}

export interface SessionTaskDependencies {
  readonly source: SessionTaskSource
  loadIdentity(): Promise<ArtifactIdentityLease>
}

export interface SessionTaskAuthorizer extends Partial<ArtifactBindingAuthorizer> {
  captureAutoReviewAuthority?(authorization: unknown, connectionGeneration: unknown): AutoReviewPairingAuthority | undefined
  captureBindingContinuity?(authorization: unknown, connectionGeneration: unknown): (() => boolean) | undefined
}

const empty = (status: number): PairingV1HttpResponse => ({ status, body: '' })

export class SessionTaskService {
  private disposed = false

  constructor(private readonly authorizer: SessionTaskAuthorizer, private readonly dependencies: SessionTaskDependencies) {}

  dispose(): void { this.disposed = true }

  handle(request: PairingV1HttpRequest): Promise<PairingV1HttpResponse> {
    if (request.path !== SESSION_TASK_PATH || request.contentType !== 'application/json') return Promise.resolve(empty(400))
    if (request.method !== 'POST') return Promise.resolve(empty(405))
    if (request.body.byteLength > SESSION_TASK_REQUEST_MAX_BYTES) return Promise.resolve(empty(413))
    return this.run(request.body, () => this.authorizer.authorizePairing?.(request.authorization, request.connectionGeneration),
      request.signal, false, () => this.authorizer.captureBindingContinuity?.(request.authorization, request.connectionGeneration))
  }

  handleDesktop(body: string, currentBinding: () => PairingAuthorizationBinding | undefined, signal?: AbortSignal):
    Promise<PairingV1HttpResponse> {
    if (Buffer.byteLength(body) > SESSION_TASK_REQUEST_MAX_BYTES) return Promise.resolve(empty(413))
    return this.run(Buffer.from(body), currentBinding, signal, true)
  }

  private async run(body: Uint8Array, currentBinding: () => PairingAuthorizationBinding | undefined, signal?: AbortSignal,
    resolveDesktopWorkspace = false, captureBindingContinuity?: () => (() => boolean) | undefined):
    Promise<PairingV1HttpResponse> {
    const desktop = resolveDesktopWorkspace ? decodeDesktopFeature(body) : undefined
    const request = desktop ? undefined : decodeSessionTask(body)
    if (!request && !desktop) return empty(400)
    let current = () => !this.disposed && !signal?.aborted
    if (!current()) return empty(401)
    try {
      const binding = currentBinding()
      if (!binding) return empty(401)
      const { pairingId, mobilePublicKeyRaw } = binding
      const continuity = request?.method === 'artifacts.create' || request?.method === 'artifacts.revise'
        ? captureBindingContinuity?.() : undefined
      const sameBinding = () => {
        if (this.disposed) return false
        try {
          const active = currentBinding()
          return active?.pairingId === pairingId && active.mobilePublicKeyRaw === mobilePublicKeyRaw
        } catch { return false }
      }
      const trusted = () => !signal?.aborted && sameBinding()
      current = trusted
      const lease = await this.dependencies.loadIdentity()
      const registeredIdentityCurrent = () => {
        if (this.disposed || lease.identity.pairingId !== pairingId) return false
        try { lease.assertCurrent(); return true } catch { return false }
      }
      // Only admitted artifact work can follow a new token for the same
      // pairing. The request and its delivery stay bound to the old token.
      const stillPaired = () => (continuity ?? sameBinding)() && registeredIdentityCurrent()
      current = () => !signal?.aborted && sameBinding() && registeredIdentityCurrent()
      if (!current()) return empty(401)
      const source = this.dependencies.source
      const result = request
        ? await source.execute(request, lease, current, signal, resolveDesktopWorkspace, stillPaired)
        : await source.desktop?.(desktop!, lease, current, signal)
      if (!result) return empty(404)
      const principalCurrent = current
      current = () => principalCurrent() && (result.canDeliver?.() ?? true)
      if (!current()) return empty(401)
      const encoded = JSON.stringify(result.response)
      return Buffer.byteLength(encoded) <= SESSION_TASK_RESPONSE_MAX_BYTES
        ? { status: 200, contentType: 'application/json', body: encoded, canDeliver: current }
        : empty(503)
    } catch {
      return empty(current() ? 503 : 401)
    }
  }
}
