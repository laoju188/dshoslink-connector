import {
  maxTaskTextBytes, taskDigest, validTaskOperationId, type AcceptedTask, type SessionTaskKind, type SessionTaskReceipt, type SessionTaskReceipts,
  type SessionTaskScope, type TaskStart,
} from './session-task-receipts.js'
import type { RoleSummary } from './role-catalog.js'

const createMethods = {
  'roles.submit': 'role', 'artifacts.create': 'artifact-create', 'artifacts.revise': 'artifact-revise',
} as const satisfies Record<string, SessionTaskKind>
const queryMethods = { 'roles.query': 'role', 'artifacts.query': 'artifact' } as const
const stopMethods = { 'roles.stop': 'role', 'artifacts.stop': 'artifact' } as const
type CreateMethod = keyof typeof createMethods
type QueryMethod = keyof typeof queryMethods
type StopMethod = keyof typeof stopMethods
export type SessionTaskMethod = CreateMethod | QueryMethod | StopMethod | 'roles.catalog'
const methods = ['roles.submit', 'roles.query', 'roles.stop',
  'artifacts.create', 'artifacts.revise', 'artifacts.query', 'artifacts.stop'] as const

export interface TaskTarget { readonly workspaceId: string; readonly sessionId: string }
interface RequestTarget extends TaskTarget { readonly operationId: string }
export interface TaskSubmission extends RequestTarget {
  readonly method: CreateMethod
  readonly targetId: string
  readonly expectedVersion: string
  readonly text: string
}
export type TaskRequest = TaskSubmission | (RequestTarget & { readonly method: QueryMethod | StopMethod })
  | (TaskTarget & { readonly method: 'capabilities' | 'roles.catalog' })
export interface TaskState {
  readonly state: 'running' | 'completed' | 'failed' | 'stopped' | 'unknown'
}
export interface TaskArtifactReference {
  readonly artifactId: string
  readonly version: string
  readonly manifestDigest: string
  readonly sourceDigest: string
}
type AcceptedReceipt = Extract<SessionTaskReceipt, { status: 'accepted' }>
export type TaskResponse = SessionTaskReceipt | (AcceptedReceipt & TaskState & { readonly artifact?: TaskArtifactReference }) |
  { readonly status: 'ok'; readonly methods: Partial<Record<SessionTaskMethod, 1>> } |
  { readonly status: 'ok'; readonly roles: readonly RoleSummary[] }
export interface TaskAccess {
  readonly scope: SessionTaskScope
  readonly sessionCreatedAt?: number
  readonly isCurrent: () => boolean
  readonly supported: (method: SessionTaskMethod) => boolean
  readonly roleCatalog?: () => readonly RoleSummary[]
  // Resolve the actual host object/model and derive the digest after checking
  // the original source or role version. This stage must have no paid effect.
  readonly prepare?: (request: TaskSubmission) => Promise<{ inputDigest: string; start: TaskStart } | undefined>
  readonly inspect?: (task: AcceptedTask) => Promise<TaskState>
  readonly stop?: (task: AcceptedTask) => Promise<TaskState>
  readonly result?: (task: AcceptedTask) => Promise<TaskArtifactReference | undefined>
}

export const SESSION_TASK_PATH = '/dshos/v1/session-task'
export const SESSION_TASK_REQUEST_MAX_BYTES = 68 * 1024
export const SESSION_TASK_RESPONSE_MAX_BYTES = 68 * 1024
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value)
const sameScope = (left: SessionTaskScope, right: SessionTaskScope) => left.accountBindingId === right.accountBindingId
  && left.computerId === right.computerId && left.bindingId === right.bindingId && left.workspaceId === right.workspaceId
  && left.parentSessionId === right.parentSessionId

function hasUniqueFlatMembers(raw: string): boolean {
  if (raw[0] !== '{') return false
  const field = /("(?:[^"\\]|\\[\s\S])*"):(?:"(?:[^"\\]|\\[\s\S])*"|1)([,}])/y
  const seen = new Set<string>()
  field.lastIndex = 1
  while (seen.size < 8) {
    const match = field.exec(raw)
    if (!match) return false
    const name = JSON.parse(match[1]) as string
    if (seen.has(name)) return false
    seen.add(name)
    if (match[2] === '}') return field.lastIndex === raw.length
  }
  return false
}

export function decodeSessionTask(body: Uint8Array): TaskRequest | undefined {
  if (body.byteLength < 1 || body.byteLength > SESSION_TASK_REQUEST_MAX_BYTES) return
  const raw = Buffer.from(body).toString('utf8')
  try {
    if (!hasUniqueFlatMembers(raw)) return
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== raw
      || !Buffer.from(raw).equals(Buffer.from(body)) || value.protocolVersion !== 1
      || (value.workspaceId !== '' && !id(value.workspaceId)) || !id(value.sessionId) || typeof value.method !== 'string') return
    if (value.method === 'capabilities' || value.method === 'roles.catalog') {
      if (Object.keys(value).length !== 4) return
      return Object.freeze(value) as TaskRequest
    }
    if (!validTaskOperationId(value.operationId)) return
    if (Object.hasOwn(queryMethods, value.method) || Object.hasOwn(stopMethods, value.method)) {
      if (Object.keys(value).length !== 5) return
      return Object.freeze(value) as TaskRequest
    }
    if (!Object.hasOwn(createMethods, value.method) || Object.keys(value).length !== 8
      || !id(value.targetId) || !id(value.expectedVersion) || typeof value.text !== 'string'
      || Buffer.byteLength(value.text) > maxTaskTextBytes || value.text.trim().length === 0
      || /[\uD800-\uDFFF]/u.test(value.text)) return
    return Object.freeze(value) as TaskRequest
  } catch {
    return undefined
  }
}

/** The same versioned boundary is used by the authenticated phone and local desktop routes. */
export class SessionTaskContract {
  constructor(private readonly receipts: SessionTaskReceipts | undefined,
    private readonly accessFor: (workspaceId: string, sessionId: string) => TaskAccess | undefined) {}

  capabilities(workspaceId: string, sessionId: string): Partial<Record<SessionTaskMethod, 1>> {
    const access = this.access(workspaceId, sessionId)
    const result: Partial<Record<SessionTaskMethod, 1>> = {}
    if (access?.isCurrent()) {
      if (access.roleCatalog && access.supported('roles.catalog')) result['roles.catalog'] = 1
      for (const method of methods) {
        if (!access.supported(method)) continue
        if (Object.hasOwn(queryMethods, method) || (Object.hasOwn(stopMethods, method) ? access.stop : access.prepare)) result[method] = 1
      }
    }
    return result
  }

  catalog(workspaceId: string, sessionId: string):
  { readonly status: 'ok'; readonly roles: readonly RoleSummary[] } | { readonly status: 'unavailable' | 'unauthorized' } {
    const access = this.access(workspaceId, sessionId)
    if (!access?.isCurrent()) return { status: 'unauthorized' }
    if (!access.roleCatalog || !access.supported('roles.catalog')) return { status: 'unavailable' }
    try {
      const roles = access.roleCatalog()
      return access.isCurrent() ? { status: 'ok', roles } : { status: 'unauthorized' }
    } catch {
      return { status: 'unavailable' }
    }
  }

  async handle(body: Uint8Array): Promise<TaskResponse> {
    const request = decodeSessionTask(body)
    if (!request) return { status: 'invalid' }
    return this.execute(request)
  }

  async execute(request: TaskRequest): Promise<TaskResponse> {
    const access = this.access(request.workspaceId, request.sessionId)
    if (!access?.isCurrent()) return { status: 'unauthorized' }
    const original = { ...access.scope }
    const stillCurrent = () => access.isCurrent() && sameScope(original, access.scope)
    if (request.method === 'capabilities') return { status: 'ok', methods: this.capabilities(request.workspaceId, request.sessionId) }
    if (request.method === 'roles.catalog') return this.catalog(request.workspaceId, request.sessionId)
    const method: SessionTaskMethod = request.method
    const available = () => stillCurrent() && access.supported(method)
    if (!available() || !this.receipts) return { status: 'unavailable' }
    try {
      if (!('operationId' in request)) return { status: 'invalid' }
      if (!('text' in request)) {
        const stop = Object.hasOwn(stopMethods, method)
        const family = stop ? stopMethods[method as StopMethod] : queryMethods[method as QueryMethod]
        if (stop && !access.stop) return { status: 'unavailable' }
        const receipt = await this.receipts.query(original, family, request.operationId, available, access.sessionCreatedAt)
        if (!stillCurrent()) return { status: 'unauthorized' }
        if (receipt.status !== 'accepted') return receipt
        const task = this.receipts.acceptedTask(original, family, request.operationId)
        const state = task && await (stop ? access.stop : access.inspect)?.(task)
        if (!stillCurrent()) return { status: 'unauthorized' }
        const artifact = task && request.method === 'artifacts.query' && state?.state === 'completed'
          ? await access.result?.(task) : undefined
        if (!stillCurrent()) return { status: 'unauthorized' }
        return state ? { ...receipt, ...state, ...(artifact ? { artifact } : {}) } : receipt
      }
      const kind = createMethods[request.method]
      const family = kind === 'role' ? 'role' : 'artifact'
      const requestDigest = taskDigest(JSON.stringify([request.method, request.targetId, request.expectedVersion, request.text]))
      const saved = await this.receipts.repeat(original, family, request.operationId, requestDigest, available)
      if (!available()) return { status: stillCurrent() ? 'unavailable' : 'unauthorized' }
      if (saved) return saved
      const binding = await access.prepare?.(request)
      if (!stillCurrent()) return { status: 'unauthorized' }
      if (!binding || !available()) return { status: 'unavailable' }
      return this.receipts.submit(original, {
        operationId: request.operationId, kind, text: request.text, inputDigest: binding.inputDigest, requestDigest,
      }, available, binding.start)
    } catch {
      // Preparation has no side effects. No durable start was claimed here.
      return { status: stillCurrent() ? 'unavailable' : 'unauthorized' }
    }
  }

  private access(workspaceId: string, sessionId: string): TaskAccess | undefined {
    if ((workspaceId !== '' && !id(workspaceId)) || !id(sessionId)) return
    const bound = this.accessFor(workspaceId, sessionId)
    if (bound?.scope.workspaceId === workspaceId && bound.scope.parentSessionId === sessionId) return bound
  }
}
