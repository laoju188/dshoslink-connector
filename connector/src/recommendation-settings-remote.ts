import { Service, type Context } from '@deepseek-ai/cordis'
import type { PhoneFeatureSettings } from './recommendation-settings.js'

export interface RecommendationRemoteResult { readonly status: number; readonly body: string }

export class RecommendationSettingsRemote extends Service {
  readonly typertRemote: { readonly service: RecommendationSettingsRemote; readonly serviceKey: string; readonly namespace: string }

  constructor(ctx: Context, private readonly profile: PhoneFeatureSettings['profile'] & { requestLocalQA?(body: string): boolean },
    namespace: 'dshosRecommendation' | 'dshosExpertSettings' = 'dshosRecommendation') {
    super(ctx, namespace)
    this.typertRemote = Object.freeze({ service: this, serviceKey: namespace, namespace })
  }

  async request(body: string): Promise<RecommendationRemoteResult> {
    const invocation = (this.ctx as unknown as { invocation?: {
      peer?: { principal?: { kind?: string }; signal?: AbortSignal }; signal?: AbortSignal
    } }).invocation
    if (invocation?.peer?.principal?.kind !== 'owner') return { status: 401, body: '' }
    const signal = invocation.signal ?? invocation.peer.signal
    if (!signal?.aborted && !invocation.peer.signal?.aborted && this.profile.requestLocalQA?.(body)) return { status: 204, body: '' }
    const response = await this.profile.handle(body, {
      ownerScope: 'desktop', isCurrent: () => !signal?.aborted, viewCurrent: () => !invocation.peer?.signal?.aborted,
      desktopRecovery: true,
    })
    if (signal?.aborted || (response.canDeliver && !response.canDeliver())) return { status: 401, body: '' }
    return { status: response.status, body: typeof response.body === 'string' ? response.body : '' }
  }
}
