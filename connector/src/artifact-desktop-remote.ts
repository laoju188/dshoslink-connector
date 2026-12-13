import { Service, type Context } from '@deepseek-ai/cordis'
import type { PairingV1HttpResponse } from './pairing-backend.js'

export interface DesktopArtifactReadResult { readonly status: number; readonly body: string }

type DesktopReader = (body: string, signal?: AbortSignal) => Promise<PairingV1HttpResponse>

export class DesktopArtifactRemote extends Service {
  readonly typertRemote: { readonly service: DesktopArtifactRemote; readonly serviceKey: 'dshosArtifacts';
    readonly namespace: 'dshosArtifacts' }

  constructor(ctx: Context, private readonly reader: () => DesktopReader | undefined) {
    super(ctx, 'dshosArtifacts')
    this.typertRemote = Object.freeze({ service: this, serviceKey: 'dshosArtifacts', namespace: 'dshosArtifacts' })
  }

  async read(body: string): Promise<DesktopArtifactReadResult> {
    const invocation = (this.ctx as unknown as { invocation?: {
      peer?: { principal?: { kind?: string }; signal?: AbortSignal }; signal?: AbortSignal
    } }).invocation
    if (invocation?.peer?.principal?.kind !== 'owner') return { status: 401, body: '' }
    const signal = invocation.signal ?? invocation.peer.signal
    const reader = this.reader()
    if (!reader || signal?.aborted) return { status: 404, body: '' }
    try {
      const response = await reader(body, signal)
      if (signal?.aborted || this.reader() !== reader || (response.canDeliver && !response.canDeliver())) {
        return { status: 401, body: '' }
      }
      const { status } = response
      return { status, body: typeof response.body === 'string' ? response.body : '' }
    } catch { return { status: 503, body: '' } }
  }
}
