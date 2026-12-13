import { z } from 'zod'
import { validTaskOperationId } from './session-task-receipts.js'

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/)
const scope = { protocolVersion: z.literal(1), workspaceId: z.union([id, z.literal('')]), sessionId: id }
const operation = { ...scope, operationId: z.string().refine(validTaskOperationId) }
const artifact = { ...operation, answerMessageId: id }
const requestSchema = z.discriminatedUnion('method', [
  z.strictObject({ ...operation, method: z.literal('roles.prepare'), roleId: id, roleVersion: id }),
  z.strictObject({ ...operation, method: z.literal('roles.prepared') }),
  z.strictObject({ ...operation, method: z.literal('roles.serialize') }),
  z.strictObject({ ...operation, method: z.literal('roles.bind'), requestId: id,
    textDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ ...operation, method: z.literal('roles.sent') }),
  z.strictObject({ ...scope, method: z.literal('artifacts.anchor'), answerMessageId: id }),
  z.strictObject({ ...scope, method: z.literal('artifacts.latest'), answerMessageId: id }),
  z.strictObject({ ...artifact, method: z.literal('artifacts.layout') }),
  z.strictObject({ ...artifact, method: z.literal('artifacts.relayout'), artifactId: id,
    baseVersion: id, sourceDigest: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().trim().min(1).max(120) }),
])

export type DesktopFeatureRequest = z.infer<typeof requestSchema>
export type DesktopRoleRequest = Extract<DesktopFeatureRequest, {
  method: 'roles.prepare' | 'roles.prepared' | 'roles.serialize' | 'roles.bind' | 'roles.sent'
}>
export type DesktopLayoutRequest = Extract<DesktopFeatureRequest, { method: 'artifacts.layout' | 'artifacts.relayout' }>
export type DesktopFeatureResult =
  | { readonly status: 'prepared'; readonly operationId: string; readonly sessionId: string;
    readonly roleId: string; readonly roleVersion: string; readonly instruction: string }
  | { readonly status: 'sent'; readonly operationId: string; readonly sessionId: string;
    readonly requestId: string; readonly messageId: string; readonly userSeq?: number }
  | { readonly status: 'bound'; readonly operationId: string; readonly sessionId: string; readonly requestId: string }
  | { readonly status: 'anchor'; readonly sessionId: string; readonly answerMessageId: string; readonly answerRevision: string }
  | { readonly status: 'operation'; readonly sessionId: string; readonly answerMessageId: string; readonly operationId: string }
  | { readonly status: 'ready'; readonly operationId: string; readonly sessionId: string; readonly answerMessageId: string;
    readonly artifactId: string; readonly version: string; readonly manifestDigest: string; readonly sourceDigest: string }
  | { readonly status: 'unauthorized' | 'unavailable' | 'conflict' | 'unsupported_content' | 'unknown' | 'not-dispatched' | 'role-changed' }

export function decodeDesktopFeature(body: Uint8Array): DesktopFeatureRequest | undefined {
  if (body.byteLength > 4096) return
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(body)
    const value: unknown = JSON.parse(raw)
    if (JSON.stringify(value) !== raw) return
    const parsed = requestSchema.safeParse(value)
    if (parsed.success) return parsed.data
  } catch { return }
}
