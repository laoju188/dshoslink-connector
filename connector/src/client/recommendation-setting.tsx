import { useId, useLayoutEffect, useMemo, useState, type ComponentType } from 'react'
import type { RecommendationSettingsResponse } from '../recommendation-settings.js'
import type { RecommendationRemoteResult } from '../recommendation-settings-remote.js'
import type { RecommendationClientState } from '../recommendation-observation.js'
import { remoteValue, type RemoteResult } from './remote-result.js'

export interface RecommendationSettingsClient { request(body: string): Promise<RemoteResult<RecommendationRemoteResult>> }

const operationPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/
const getRequest = JSON.stringify({ protocolVersion: 1, action: 'get' })
type Snapshot = Pick<RecommendationSettingsResponse, 'protocolVersion' | 'scope' | 'settings' | 'receipt' | 'recentDesktopOperationId'> &
  Partial<Pick<RecommendationSettingsResponse, 'generationAvailable' | 'adoptionAvailable' | 'qa'>>
interface PendingSetting { readonly scope: string; readonly operationId: string }

export function recordRecommendationClientQA(remote: RecommendationSettingsClient, state: RecommendationClientState, attempt?: number): void {
  void Promise.resolve().then(() => remote.request(JSON.stringify({ protocolVersion: 1, action: 'recommendation-qa', state,
    ...(attempt === undefined ? {} : { attempt }) }))).catch(() => {})
}

function decode(reply: RemoteResult<RecommendationRemoteResult>, recommendation: boolean): Snapshot {
  const result = remoteValue(reply)
  if (result.status !== 200 || result.body.length > 1024) throw Error('recommendation_settings_read')
  const value = JSON.parse(result.body) as Snapshot
  if (value.protocolVersion !== 1 || typeof value.scope !== 'string' || !/^[a-f0-9]{64}$/.test(value.scope) ||
    (recommendation && (typeof value.generationAvailable !== 'boolean' || typeof value.adoptionAvailable !== 'boolean')) ||
    !Number.isSafeInteger(value.settings?.revision) || value.settings.revision < 0 || typeof value.settings.enabled !== 'boolean') {
    throw Error('recommendation_settings_response')
  }
  return value
}

/** The composer only polls the settings snapshot. Recommendation views and
 * role queries are opened by their respective controls after confirmation. */
export class FeaturePreference {
  private readonly listeners = new Set<() => void>()
  readonly pending = new WeakMap<RecommendationSettingsClient, PendingSetting>()
  private confirmed?: Snapshot
  private active?: object
  private update = 0
  private closePending?: { scope: string; revision: number }

  constructor(readonly recommendation: boolean) {}

  snapshot = (): string | false | undefined => {
    if (this.closePending) return false
    if (!this.confirmed) return undefined
    return this.confirmed.settings.enabled ? `${this.confirmed.scope}:${this.confirmed.settings.revision}` : false
  }

  qaSnapshot = (): boolean => this.recommendation && this.confirmed?.qa === true

  setClosePending(value: boolean): void {
    const confirmed = this.confirmed
    this.closePending = value && confirmed ? { scope: confirmed.scope, revision: confirmed.settings.revision } : undefined
    this.notify()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  accept(value: Snapshot): void {
    if (this.confirmed?.scope === value.scope && this.confirmed.settings.revision > value.settings.revision) return
    this.update++
    this.confirmed = value
    const closing = this.closePending
    if (closing && (value.scope !== closing.scope || !value.settings.enabled || value.settings.revision > closing.revision)) {
      this.closePending = undefined
    }
    this.notify()
  }

  private notify = () => { for (const listener of this.listeners) listener() }

  attach(remote: RecommendationSettingsClient): () => void {
    const token = {}
    this.active = token
    this.confirmed = undefined
    this.notify()
    let busy = false, qaReady = false
    const refresh = async () => {
      if (busy || document.visibilityState === 'hidden') return
      busy = true
      const update = this.update
      const current = () => this.active === token && this.update === update
      try {
        const value = decode(await remote.request(getRequest), this.recommendation)
        if (current()) {
          this.accept(value)
          if (!qaReady && this.qaSnapshot()) {
            qaReady = true
            recordRecommendationClientQA(remote, 'ready')
          }
        }
      } catch {
        if (current()) { this.confirmed = undefined; this.notify() }
      } finally { busy = false }
    }
    const check = () => { void refresh() }
    const timer = window.setInterval(check, 1500)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    check()
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
      if (this.active === token) { this.active = undefined; this.confirmed = undefined; this.notify() }
    }
  }
}

export function newRecommendationOperationId(): string {
  const random = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...random)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function receiptMessage(value: Snapshot, operationId: string): string {
  const receipt = value.receipt
  if (!receipt || receipt.operationId !== operationId) throw Error('recommendation_setting_receipt')
  switch (receipt.status) {
    case 'unknown': return '电脑尚未确认这次设置。可以再次核对。'
    case 'saved':
      return receipt.settings.revision === value.settings.revision
        ? (value.settings.enabled ? '电脑已保存开启偏好。' : '电脑已确认关闭。')
        : '原操作已确认，电脑随后更新了设置。'
    case 'conflict': return '另一端先更新了设置，请按当前值重新选择。'
    case 'not-saved': return '电脑未能保存这次设置。'
    case 'invalid':
    case 'unauthorized':
    case 'operation-conflict': return '电脑拒绝了这次设置。'
    default: throw Error('recommendation_setting_receipt')
  }
}

interface SettingsView {
  readonly snapshot?: Snapshot
  readonly pending: boolean
  readonly busy: boolean
  readonly message: string
}

const initialView: SettingsView = { pending: false, busy: false, message: '正在读取电脑设置…' }

interface SettingIntent {
  readonly enabled: boolean
  readonly basis: Snapshot
  readonly visibility: number
}

function sameSetting(first: Snapshot, second: Snapshot): boolean {
  return first.scope === second.scope && first.settings.revision === second.settings.revision &&
    first.settings.enabled === second.settings.enabled
}

const changedSetting = '电脑设置已更新，请按当前值重新选择。'
const cancelledSetting = '设置页已切换，本次设置未提交。'

interface PreferenceSwitchProps {
  readonly label: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly describedBy: string
  onChange(checked: boolean): void
}

const offSwitchOutline = `
  [data-dshos-feature-switch] > button[aria-checked=false],
  [data-dshos-feature-switch] > button[aria-checked=false] > span {
    box-shadow:inset 0 0 0 1px var(--dsw-alias-label-secondary,GrayText);
  }
`

function FallbackSwitch({ label, checked, disabled, describedBy, onChange }: PreferenceSwitchProps) {
  return <>
    <style>{`
      .dshos-setting-switch { box-sizing:border-box; width:36px; height:20px; padding:2px; border:0; border-radius:999px;
        cursor:pointer; background:var(--dsw-alias-border-l3,#78818e); display:block; }
      .dshos-setting-switch[aria-checked=true] { background:var(--dsw-alias-brand-primary,#2563eb); }
      .dshos-setting-switch:disabled { opacity:.55; cursor:default; }
      .dshos-setting-switch:focus-visible { outline:2px solid var(--dsw-focus-ring-color,Highlight); outline-offset:2px; }
      .dshos-setting-switch span { display:block; width:16px; height:16px; border-radius:50%;
        background:var(--dsw-alias-switch-thumb,#fff); }
      .dshos-setting-switch[aria-checked=true] span { transform:translateX(16px);
        background:var(--dsw-alias-label-primary-foreground,#fff); }
      @media (forced-colors:active) {
        .dshos-setting-switch { outline:1px solid ButtonText; }
        .dshos-setting-switch span { background:ButtonText; }
      }
    `}</style>
    <button className="dshos-setting-switch" type="button" role="switch" aria-label={label}
      aria-checked={checked} aria-describedby={describedBy} disabled={disabled} onClick={() => onChange(!checked)}>
      <span aria-hidden="true" />
    </button>
  </>
}

const PreferenceSwitch: ComponentType<PreferenceSwitchProps> = (() => {
  try {
    // Resolve through the host loader when this primitive is available.
    const load = typeof require === 'function' ? require : undefined
    const primitives = load?.('@deepseek-ai/dsh-client-ui-primitives') as { Switch?: ComponentType<PreferenceSwitchProps> } | undefined
    if (typeof primitives?.Switch === 'function') return primitives.Switch
  } catch { /* Older hosts can render the local equivalent. */ }
  return FallbackSwitch
})()

type AutoSnapshot = { mode: 'active' | 'off' | 'conflict' | 'closing' | 'unavailable'; revision: string }

export function AutoReviewSetting({ remote }: { remote: RecommendationSettingsClient }): JSX.Element {
  const label = '自动审查（实验性）'
  const id = useId()
  const [snapshot, setSnapshot] = useState<AutoSnapshot>()
  const [busy, setBusy] = useState(false)
  const source = useMemo(() => ({ active: false, generation: 0 }), [remote])
  async function request(body: string) {
    if (!source.active || document.visibilityState === 'hidden') return
    const generation = ++source.generation
    setBusy(true)
    let value: AutoSnapshot | undefined
    try {
      const response = remoteValue(await remote.request(body))
      if (response.status === 200 || response.status === 409) value = JSON.parse(response.body) as AutoSnapshot
    } catch { /* Recheck the actual host before offering another action. */ }
    if (generation === source.generation && source.active) {
      setSnapshot(value)
      setBusy(false)
    }
  }
  useLayoutEffect(() => {
    source.active = true
    const read = () => { void request('get') }
    read()
    document.addEventListener('visibilitychange', read)
    return () => {
      source.active = false
      source.generation++
      document.removeEventListener('visibilitychange', read)
    }
  }, [source])
  const ready = snapshot?.mode === 'active' || snapshot?.mode === 'off'
  return <section aria-label={label} style={{ display: 'grid', gap: 8, padding: 16 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }}>
      <strong style={{ fontWeight: 500 }}>{label}</strong>
      <div data-dshos-feature-switch="" aria-busy={busy}>
        <style>{offSwitchOutline}</style>
        <PreferenceSwitch label={label} checked={snapshot?.mode === 'active'} describedBy={id}
          disabled={busy || !ready}
          onChange={enabled => {
            if (ready && !busy && enabled === (snapshot?.mode === 'off')) {
              void request((enabled ? 'enable:' : 'disable:') + snapshot?.revision)
            }
          }} />
      </div>
    </div>
    <small id={id} style={{ color: 'var(--dsw-alias-label-secondary, CanvasText)' }}>
      开启后，可在配对手机的当前会话确认 Link 自动审查。原有文件访问范围和人工审批规则继续生效。当前模型会审查会话上下文和待审工具参数，可能产生额外用量。关闭会停止相关回合的自动审查。
    </small>
    {!busy && !ready && <>
      <small role="status">{snapshot?.mode === 'conflict'
        ? 'DSH 已启用其他自动审查，Link 自动审查已关闭。请先将相关会话切回「仅可查看」或「工作区内修改」，再停用原插件。'
        : '请核对电脑上的审查状态。'}</small>
      <button type="button" onClick={() => { void request('get') }}>核对审查状态</button>
    </>}
  </section>
}

export function RecommendationSetting({ remote, feature: linked }: { remote: RecommendationSettingsClient; feature?: FeaturePreference }): JSX.Element {
  const local = useMemo(() => new FeaturePreference(true), [])
  const feature = linked ?? local
  const label = feature.recommendation ? '推荐下一句' : '专业助手'
  const descriptionId = useId()
  const source = useMemo(() => ({
    generation: 0, active: false, visibility: 0, phase: undefined as 'read' | 'write' | undefined,
    snapshot: undefined as Snapshot | undefined, queued: undefined as SettingIntent | undefined,
  }), [remote, feature])
  const [view, setView] = useState(initialView)

  const canSubmit = (intent: SettingIntent) => intent.visibility === source.visibility && document.visibilityState !== 'hidden'

  const refresh = async (intent?: SettingIntent): Promise<void> => {
    if (!source.active || document.visibilityState === 'hidden') return
    if (source.phase) {
      if (intent && source.phase === 'read' && (!source.queued || !canSubmit(source.queued))) {
        source.queued = intent
        setView({ snapshot: intent.basis, pending: true, busy: true, message: '正在核对电脑设置，随后确认本次操作…' })
      }
      return
    }
    const generation = source.generation
    const current = () => source.active && source.generation === generation
    const original = source.snapshot
    let operationId: string | undefined
    let visible: Snapshot | undefined
    let submission: { enabled: boolean; expectedRevision: number } | undefined
    let recoveredFromComputer = false
    source.phase = intent ? 'write' : 'read'
    if (intent) {
      setView({ snapshot: intent.basis, pending: true, busy: true, message: '等待电脑确认设置…' })
    }
    try {
      visible = decode(await remote.request(getRequest), feature.recommendation)
      if (!current()) return
      const pending = feature.pending.get(remote)
      operationId = pending?.scope === visible.scope ? pending.operationId : undefined
      if (!operationId && !intent && original?.scope !== visible.scope &&
        typeof visible.recentDesktopOperationId === 'string' && operationPattern.test(visible.recentDesktopOperationId)) {
        operationId = visible.recentDesktopOperationId
        recoveredFromComputer = true
      }
      if (operationId === undefined && intent) {
        const message = !canSubmit(intent) ? cancelledSetting : !sameSetting(intent.basis, visible) ? changedSetting : ''
        if (message) {
          setView({ snapshot: visible, pending: false, busy: false, message })
          return
        }
        if (!intent.enabled) feature.setClosePending(true)
        operationId = newRecommendationOperationId()
        feature.pending.set(remote, { scope: visible.scope, operationId })
        submission = { enabled: intent.enabled, expectedRevision: visible.settings.revision }
      }
      let message = ''
      if (operationId !== undefined) {
        const result = decode(await remote.request(JSON.stringify({
          protocolVersion: 1, scope: visible.scope, operationId,
          ...(submission ? { action: 'set', ...submission } : { action: 'receipt' }),
        })), feature.recommendation)
        if (!current()) return
        if (result.scope !== visible.scope) throw Error('recommendation_settings_scope')
        message = receiptMessage(result, operationId)
        if (result.receipt?.status !== 'unknown') {
          if (feature.pending.get(remote)?.operationId === operationId) feature.pending.delete(remote)
          operationId = undefined
          if (recoveredFromComputer) message = '已核对电脑最近一次设置。'
        }
        visible = result
      }
      if (!message && original && (original.scope !== visible.scope || original.settings.revision !== visible.settings.revision)) {
        message = '电脑设置已更新。'
      }
      if (operationId === undefined && (!visible.settings.enabled || (intent?.enabled === true && visible.receipt?.status === 'saved'))) {
        feature.setClosePending(false)
      }
      setView({ snapshot: visible, pending: operationId !== undefined, busy: false, message })
    } catch {
      if (!current()) return
      if (intent && !intent.enabled && !visible && canSubmit(intent)) feature.setClosePending(true)
      setView({ snapshot: visible, pending: operationId !== undefined, busy: false, message: operationId
        ? '电脑确认待查。可以再次核对。' : intent ? '本次设置未提交，请再次核对电脑。' : '暂无法读取电脑设置。' })
    } finally {
      if (current()) {
        const queued = source.queued
        source.queued = undefined
        source.snapshot = visible
        source.phase = undefined
        if (visible) feature.accept(visible)
        if (queued) {
          const message = !canSubmit(queued) ? cancelledSetting
            : operationId !== undefined ? '上一笔设置还待核对，本次设置未提交。'
            : visible && !sameSetting(queued.basis, visible) ? changedSetting : ''
          if (message) setView({ snapshot: visible, pending: operationId !== undefined, busy: false, message })
          else void refresh(queued)
        }
      }
    }
  }

  useLayoutEffect(() => {
    source.generation++
    source.active = true
    source.phase = undefined
    source.snapshot = undefined
    setView(initialView)
    const read = () => { void refresh() }
    read()
    const interval = window.setInterval(read, 5000)
    const visibilityChanged = () => {
      if (document.visibilityState === 'hidden') source.visibility++
      else read()
    }
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      source.active = false
      source.queued = undefined
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [source])

  const shown = source.active ? view : initialView
  const snapshot = shown.snapshot
  return <section aria-label={label} aria-describedby={descriptionId} style={{ display: 'grid', gap: 8, padding: 16 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: 16 }}>
      <div style={{ minWidth: 0, display: 'grid', gap: 4 }}>
        <strong style={{ fontWeight: 500 }}>{label}</strong>
        <small id={descriptionId} style={{ color: 'var(--dsw-alias-label-secondary, CanvasText)' }}>{feature.recommendation
          ? '电脑和手机同步。开启后，推荐可能使用当前 DSH 模型额度，每天最多尝试 50 次。关闭前已开始的请求仍可能计费。'
          : '电脑和手机同步。选好角色后，使用原发送按钮或快捷键发送。'}</small>
      </div>
      {snapshot && <div data-dshos-feature-switch="" style={{ flex: 'none' }} aria-busy={shown.busy}>
        <style>{offSwitchOutline}</style>
        <PreferenceSwitch label={label} checked={snapshot.settings.enabled} describedBy={descriptionId}
          disabled={shown.pending && !shown.busy}
          onChange={enabled => { void refresh({ enabled, basis: snapshot, visibility: source.visibility }) }} />
      </div>}
    </div>
    {shown.message && <small role="status">{shown.message}</small>}
    {(shown.pending || !shown.snapshot) && <button type="button" disabled={shown.busy}
      onClick={() => { void refresh() }}>核对电脑设置</button>}
  </section>
}
