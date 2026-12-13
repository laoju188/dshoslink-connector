import { Service, type Context } from '@deepseek-ai/cordis'
import type { PairingV1HttpResponse } from './pairing-backend.js'

export interface DesktopTaskResult { readonly status: number; readonly body: string }
type DesktopTaskHandler = (body: string, signal?: AbortSignal) => Promise<PairingV1HttpResponse>

export class DesktopTaskRemote extends Service {
  readonly typertRemote: { readonly service: DesktopTaskRemote; readonly serviceKey: 'dshosSessionTasks';
    readonly namespace: 'dshosSessionTasks' }

  constructor(ctx: Context, private readonly handler: () => DesktopTaskHandler | undefined) {
    super(ctx, 'dshosSessionTasks')
    this.typertRemote = Object.freeze({ service: this, serviceKey: 'dshosSessionTasks', namespace: 'dshosSessionTasks' })
  }

  async request(body: string): Promise<DesktopTaskResult> {
    const invocation = (this.ctx as unknown as { invocation?: {
      peer?: { principal?: { kind?: string }; signal?: AbortSignal }; signal?: AbortSignal
    } }).invocation
    if (invocation?.peer?.principal?.kind !== 'owner') return { status: 401, body: '' }
    const signal = invocation.signal ?? invocation.peer.signal
    const handler = this.handler()
    if (!handler || signal?.aborted) return { status: 404, body: '' }
    try {
      const response = await handler(body, signal)
      if (signal?.aborted || this.handler() !== handler || (response.canDeliver && !response.canDeliver())) {
        return { status: 401, body: '' }
      }
      return { status: response.status, body: typeof response.body === 'string' ? response.body : '' }
    } catch { return { status: 503, body: '' } }
  }
}
