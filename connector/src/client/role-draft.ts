import type { DesktopFeatureResult } from '../desktop-feature-contract.js'
import type { RecommendationDockProps } from './recommendation-dock.js'
import type { DesktopTaskClient } from './role-catalog-control.js'
import { remoteValue } from './remote-result.js'

export const roleSource = 'dshos-link-role'
export const roleClipboardText = '[专业助手]'
export interface RoleReference {
  readonly sessionId: string
  readonly operationId: string
  readonly roleId: string
  readonly roleVersion: string
}
export interface InputOccurrence {
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly occurrenceId: number
}
export interface RoleDraftInput {
  readonly phase: string
  readonly draftRev: number
  readonly occurrences: readonly InputOccurrence[]
  readonly attachmentIds: readonly unknown[]
}
type Span = ReturnType<RecommendationDockProps['inputActions']['captureInsertion']>
export interface RoleComposer {
  readonly state: { getSnapshot(): RoleDraftInput; subscribe(listener: () => void): () => void }
  insertReference(reference: { source: string; ref: string; label: string; clipboardText: string }, span: Span): boolean
  focus(): void
}

export function decodeRoleReference(ref: string): RoleReference {
  const value: unknown = JSON.parse(ref)
  const id = /^[A-Za-z0-9_.:-]{1,256}$/
  if (!Array.isArray(value) || value.length !== 4 || value.some(item => typeof item !== 'string' || !id.test(item)) ||
    !/^[A-Za-z0-9_-]{22}$/.test(value[1])) throw Error('role_reference_invalid')
  const [sessionId, operationId, roleId, roleVersion] = value as string[]
  return { sessionId: sessionId!, operationId: operationId!, roleId: roleId!, roleVersion: roleVersion! }
}

export function createRoleReference(reference: RoleReference, label: string) {
  return { source: roleSource,
    ref: JSON.stringify([reference.sessionId, reference.operationId, reference.roleId, reference.roleVersion]),
    label, clipboardText: roleClipboardText }
}

export async function desktopFeature(remote: DesktopTaskClient, method: string, target: { sessionId: string },
  fields: object = {}): Promise<DesktopFeatureResult> {
  const reply = remoteValue(await remote.request(JSON.stringify({ protocolVersion: 1, method, workspaceId: '',
    sessionId: target.sessionId, ...fields })))
  if (reply.status !== 200 || reply.body.length > 69632) throw Error('desktop_action_unavailable')
  return JSON.parse(reply.body) as DesktopFeatureResult
}

/** Map the host's single atomic role chip to its detect span. Quotes and other
 * references each occupy one detect character even when their clipboard text is longer. */
export function roleChipSpan(editor: HTMLElement, input: RoleDraftInput): Span | undefined {
  const chips = editor.querySelectorAll(`[data-composer-chip="${roleSource}"]`)
  if (chips.length !== 1 || input.occurrences.filter(item => item.source === roleSource).length !== 1) return
  const role = chips[0]
  let offset = 0
  for (const [index, paragraph] of Array.from(editor.children).entries()) {
    if (!(paragraph instanceof HTMLElement) || paragraph.tagName !== 'P') return
    if (index > 0) offset++
    for (const item of paragraph.childNodes) {
      if (item === role) return { start: offset, end: offset + 1, draftRev: input.draftRev }
      if (item instanceof Text) offset += item.data.length
      else if (item instanceof HTMLElement) {
        if (item.matches('[data-composer-chip], [data-composer-quote], [data-composer-command]')) offset++
        else if (item.tagName === 'BR') {
          if (item.nextSibling) offset++
        } else if (item.matches('[data-lexical-text]')) offset += item.textContent?.length ?? 0
        else return
      } else return
    }
  }
}
