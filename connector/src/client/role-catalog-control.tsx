import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { maxRoleCatalogBytes, maxRoleCatalogEntries, searchRoleSummaries, type RoleSummary } from '../role-summary.js'
import type { DesktopTaskResult } from '../session-task-desktop-remote.js'
import type { RecommendationDockProps } from './recommendation-dock.js'
import { newRecommendationOperationId, type FeaturePreference } from './recommendation-setting.js'
import { remoteValue, type RemoteResult } from './remote-result.js'
import { createRoleReference, decodeRoleReference, desktopFeature, roleChipSpan, roleSource,
  type InputOccurrence, type RoleComposer, type RoleDraftInput, type RoleReference } from './role-draft.js'

export interface DesktopTaskClient { request(body: string): Promise<RemoteResult<DesktopTaskResult>> }
export interface RoleCatalogControlProps extends Pick<RecommendationDockProps, 'inputActions'> {
  readonly remote: DesktopTaskClient
  readonly composerFor: (sessionId: string) => RoleComposer | undefined
  readonly feature: FeaturePreference
  readonly useSession: <T>(select: (session: { readonly sessionId: string; readonly removed: boolean }) => T) => T
  useInput<T>(select: (value: RoleDraftInput) => T): T
}

const editorSelector = '[role="textbox"][contenteditable="true"]'
const control = {
  padding: '0 4px 0 8px', border: 0, borderRadius: 'var(--dsw-radius-sm, 6px)', height: 28,
  color: 'var(--dshos-role-control-color, var(--dsw-alias-label-secondary, CanvasText))',
  fontFamily:'inherit', fontSize:13, fontWeight:500, lineHeight:'20px', cursor: 'pointer',
} as const
const dropdown = `
[data-dshos-role-trigger],[data-dshos-role-action],[data-dshos-role-menu] button {background:transparent}
[data-dshos-role-option] {font-weight:500}
[data-dshos-role-menu]:popover-open {display:flex;flex-direction:column;overflow:hidden}
[data-dshos-role-list] {min-height:0;overflow:auto;overscroll-behavior:contain;padding:2px}
[data-dshos-role-footer] {display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;flex:none;padding-top:6px;
  border-top:1px solid var(--dsw-alias-border-secondary, color-mix(in srgb, CanvasText 16%, Canvas))}
[data-dshos-role-trigger]:hover,[data-dshos-role-trigger][aria-expanded=true],
[data-dshos-role-option]:hover,[data-dshos-role-option][aria-current=true] {
  background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 9%, Canvas));
}
[data-dshos-role-option][aria-pressed=true] {
  background:color-mix(in srgb, var(--dsw-alias-state-business-primary, #1769c2) 15%, Canvas);
  box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary, #1769c2) 55%, Canvas);
  font-weight:650;
}
[data-dshos-role-menu] button[data-dshos-role-confirm]:enabled {
  background:var(--dsw-alias-state-business-primary, #245b9b);--dshos-role-control-color:white
}
[data-dshos-role-menu] button:disabled {opacity:.55;cursor:default}
[data-dshos-role-menu] button:focus-visible {outline:2px solid Highlight;outline-offset:-2px}
`

async function readCatalog(remote: DesktopTaskClient, sessionId: string): Promise<readonly RoleSummary[]> {
  const response = remoteValue(await remote.request(JSON.stringify({
    protocolVersion: 1, method: 'roles.catalog', workspaceId: '', sessionId,
  })))
  if (response.status !== 200 || new TextEncoder().encode(response.body).byteLength > maxRoleCatalogBytes) throw Error('role_catalog_unavailable')
  const value = JSON.parse(response.body) as { status?: unknown; roles?: unknown }
  if (value?.status !== 'ok' || !Array.isArray(value.roles) || !value.roles.length || value.roles.length > maxRoleCatalogEntries
    || new Set(value.roles.map(role => role?.id)).size !== value.roles.length
    || value.roles.some(role => !role || typeof role.id !== 'string' || typeof role.version !== 'string'
      || typeof role.name !== 'string' || typeof role.description !== 'string'
      || typeof role.inputHint !== 'string' || typeof role.expectedOutput !== 'string'
      || !Array.isArray(role.keywords) || role.keywords.some((word: unknown) => typeof word !== 'string'))) {
    throw Error('role_catalog_unavailable')
  }
  return value.roles as RoleSummary[]
}

export function RoleCatalogControl({ remote, composerFor, feature, useSession, useInput, inputActions }: RoleCatalogControlProps): JSX.Element | null {
  const session = useSession(value => value)
  const input = useInput(value => value)
  if (!session || typeof session.sessionId !== 'string' || session.removed) return null
  return <RoleBrowser key={session.sessionId} remote={remote} composerFor={composerFor} feature={feature}
    sessionId={session.sessionId} input={input} inputActions={inputActions} />
}

function RoleBrowser({ remote, composerFor, feature, sessionId, input, inputActions }: { remote: DesktopTaskClient; sessionId: string;
  feature: FeaturePreference;
  input: RoleDraftInput;
  composerFor: RoleCatalogControlProps['composerFor'];
  inputActions: RoleCatalogControlProps['inputActions'] }) {
  const panelId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const origin = useRef<HTMLSpanElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const launcher = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<{ editor: HTMLElement; range?: Range }>()
  const sequence = useRef(0)
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [query, setQuery] = useState('')
  const [roles, setRoles] = useState<readonly RoleSummary[]>([])
  const [selected, setSelected] = useState<RoleSummary>()
  const [preparing, setPreparing] = useState(false)
  const [notice, setNotice] = useState('')
  const operation = useRef<string>()
  const editorState = useRef(inputActions)
  editorState.current = inputActions
  const enabled = useSyncExternalStore(feature.subscribe, feature.snapshot)
  const activeRole = input?.occurrences.find((item: InputOccurrence) => item.source === roleSource)
  let activeReference: RoleReference | undefined
  try { if (activeRole) activeReference = decodeRoleReference(activeRole.ref) }
  catch { /* The native send guard remains responsible for an invalid reference. */ }
  const isCurrentRole = (role: RoleSummary) => activeReference?.sessionId === sessionId &&
    activeReference.roleId === role.id && activeReference.roleVersion === role.version
  const visible = () => panel.current?.matches(':popover-open') === true
  useEffect(() => () => { sequence.current++ }, [remote])
  useLayoutEffect(() => {
    if (enabled !== false || !activeRole || input.phase !== 'plain') return
    const editor = currentEditor()
    const composer = composerFor(sessionId)
    const current = composer?.state.getSnapshot()
    const span = editor && current?.phase === 'plain' ? roleChipSpan(editor, current) : undefined
    if (span) inputActions.insertText('', span)
  }, [enabled, activeRole, input?.draftRev, input?.phase, inputActions, composerFor, sessionId])

  async function load() {
    const grant = feature.snapshot()
    if (!grant || !visible()) return
    const attempt = ++sequence.current
    setState('loading')
    try {
      const catalog = await readCatalog(remote, sessionId)
      if (sequence.current !== attempt || feature.snapshot() !== grant || !visible()) return
      setRoles(catalog)
      setState('ready')
    } catch {
      if (sequence.current === attempt && feature.snapshot() === grant && visible()) setState('unavailable')
    }
  }

  function currentEditor() {
    return origin.current?.closest('[data-composer-card]')?.querySelector<HTMLElement>(editorSelector)
  }

  function position() {
    const popup = panel.current, trigger = launcher.current
    if (!popup || !trigger) return
    const anchor = trigger.getBoundingClientRect()
    const viewportWidth = document.documentElement.clientWidth
    const width = Math.min(338, viewportWidth - 16)
    const upward = anchor.top >= 300 || anchor.top > window.innerHeight - anchor.bottom
    popup.style.width = `${width}px`
    popup.style.left = `${Math.min(Math.max(8, anchor.left), viewportWidth - width - 8)}px`
    popup.style.maxHeight = `${Math.max(64, Math.min(484, upward ? anchor.top - 14 : window.innerHeight - anchor.bottom - 14))}px`
    popup.style.top = upward ? 'auto' : `${anchor.bottom + 6}px`
    popup.style.bottom = upward ? `${window.innerHeight - anchor.top + 6}px` : 'auto'
  }

  function show() {
    if (!feature.snapshot()) return
    if (visible()) { close(true); return }
    const editor = currentEditor()
    const selection = document.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    returnFocus.current = editor ? { editor, range: range && editor.contains(range.commonAncestorContainer)
      ? range.cloneRange() : undefined } : undefined
    setQuery('')
    setSelected(undefined)
    setNotice('')
    setPreparing(false)
    operation.current = undefined
    setRoles([])
    panel.current?.showPopover()
    position()
    setOpen(true)
    search.current?.focus()
    void load()
  }

  function close(restore: boolean) {
    sequence.current++
    setOpen(false)
    const prior = returnFocus.current
    returnFocus.current = undefined
    if (visible()) panel.current?.hidePopover()
    if (!restore) return
    if (!prior?.editor.isConnected) { launcher.current?.focus({ preventScroll: true }); return }
    prior.editor.focus({ preventScroll: true })
    if (prior.range && prior.editor.contains(prior.range.commonAncestorContainer)) {
      const selection = document.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(prior.range)
    }
  }

  useEffect(() => {
    setOpen(false)
    const popup = panel.current
    if (!popup) return
    const dismissed = () => { if (!popup.matches(':popover-open')) close(false) }
    popup.addEventListener('toggle', dismissed)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      sequence.current++
      if (popup.matches(':popover-open')) popup.hidePopover()
      popup.removeEventListener('toggle', dismissed)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [enabled])

  function select(role: RoleSummary | undefined) {
    operation.current = undefined
    setSelected(role)
    setNotice('')
  }

  function remove() {
    const editor = currentEditor()
    const composer = composerFor(sessionId)
    const current = composer?.state.getSnapshot()
    const span = editor && current?.phase === 'plain' ? roleChipSpan(editor, current) : undefined
    if (!span || !inputActions.insertText('', span)) {
      setNotice('角色位置暂不可用。可在输入框中选中角色标签并删除。')
      return
    }
    setNotice('')
    composer?.focus()
  }

  async function readSend(ref: string) {
    const current = () => composerFor(sessionId)?.state.getSnapshot().occurrences.some(item =>
      item.source === roleSource && item.ref === ref)
    const attempt = ++sequence.current
    try {
      const { operationId } = decodeRoleReference(ref)
      const result = await desktopFeature(remote, 'roles.sent', { sessionId }, { operationId })
      if (sequence.current !== attempt || !current()) return
      if (result.status === 'not-dispatched') setNotice('宿主尚未收到这次角色发送。核对原稿后可手动发送。')
      else if (result.status === 'sent' && result.sessionId === sessionId && result.operationId === operationId) {
        setNotice('宿主已接收原消息。')
      } else setNotice('发送结果尚未确认。请保留原稿，稍后查回。')
    } catch {
      if (sequence.current === attempt && current()) setNotice('暂时无法查回。请核对配对和会话。')
    }
  }

  async function insert(role: RoleSummary) {
    const grant = feature.snapshot()
    const composer = composerFor(sessionId)
    if (!grant || !composer || preparing || input?.phase !== 'plain' || typeof inputActions?.captureInsertion !== 'function') return
    const revision = inputActions.captureInsertion().draftRev
    const inputAtStart = composer.state.getSnapshot()
    const previous = inputAtStart.occurrences.filter(item => item.source === roleSource)
    const attempt = ++sequence.current
    const operationId = operation.current ??= newRecommendationOperationId()
    const active = () => sequence.current === attempt && feature.snapshot() === grant && visible() && panel.current?.isConnected
    setNotice('')
    setPreparing(true)
    try {
      const result = await desktopFeature(remote, 'roles.prepare', { sessionId },
        { operationId, roleId: role.id, roleVersion: role.version })
      if (!active()) return
      if (result.status === 'role-changed') {
        setNotice('角色已更新，请重新打开目录并选择。原稿已保留。')
        return
      }
      if (result.status !== 'prepared' || result.sessionId !== sessionId || result.operationId !== operationId ||
        result.roleId !== role.id || result.roleVersion !== role.version || typeof result.instruction !== 'string' ||
        !result.instruction.trim()) throw Error('role_prepare_response')
      const latest = composer.state.getSnapshot()
      if (editorState.current !== inputActions || composerFor(sessionId) !== composer ||
        latest.phase !== 'plain' || latest.draftRev !== revision) {
        setNotice('草稿已变化。请核对后再次插入。')
        return
      }
      const editor = currentEditor()
      const span = previous.length === 0 ? { start: 0, end: 0, draftRev: revision } : editor && roleChipSpan(editor, latest)
      if (!span || !composer.insertReference(createRoleReference({ sessionId, operationId,
        roleId: role.id, roleVersion: role.version }, role.name), span)) {
        setNotice('无法更换角色。请核对输入框中的角色标签。')
        return
      }
      const prior = returnFocus.current
      if (prior) returnFocus.current = { editor: prior.editor }
      operation.current = undefined
      close(true)
    } catch {
      if (active()) setNotice('无法准备角色指令。请确认配对和当前会话。')
    } finally {
      if (active()) setPreparing(false)
    }
  }

  const matches = searchRoleSummaries(roles, query)
  if (!enabled) return <span ref={origin} hidden />
  return <>
    <span ref={origin} hidden />
    <style>{dropdown}</style>
    {activeRole ? <span id={`${panelId}-current`} hidden>当前专家：{activeRole.label}</span> : null}
    <button type="button" ref={launcher} style={{ ...control, display:'inline-flex', alignItems:'center', minWidth:0 }}
      data-dshos-role-trigger="" aria-controls={panelId} aria-expanded={open} aria-label={activeRole ? '更换角色' : undefined}
      aria-describedby={activeRole ? `${panelId}-current` : undefined} title={activeRole?.label}
      onKeyDown={event => { if (event.key === 'ArrowDown' && !open) { event.preventDefault(); show() } }}
      onClick={show}><span style={{ maxWidth:'min(160px, 36vw)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
        {activeRole?.label ?? '专业助手'}</span><span aria-hidden="true" style={{ flex:'none', marginLeft:6,
        width:5, height:5, borderRight:'1px solid', borderBottom:'1px solid', transform:'translateY(-2px) rotate(45deg)' }}/></button>
    {activeRole ? <button type="button" data-dshos-role-action="" style={control} disabled={input.phase !== 'plain'}
      aria-label={`移除角色 ${activeRole.label}`} onClick={remove}>移除角色</button> : null}
    {activeRole && input.phase === 'plain' ? <button type="button" data-dshos-role-action="" style={control}
      onClick={() => void readSend(activeRole.ref)}>查回发送</button> : null}
    {!open && notice ? <span role="status">{notice}</span> : null}
    <div {...{ popover: 'auto' }} ref={panel} id={panelId} data-dshos-role-menu="" role="region" aria-label="专业助手"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); close(true); return }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' || event.nativeEvent.isComposing) return
        const options = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>('[data-dshos-role-option]:not(:disabled)') ?? [])
        if (event.target !== search.current && !options.includes(event.target as HTMLButtonElement)) return
        if (!options.length) return
        event.preventDefault()
        const index = options.indexOf(event.target as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? options.length - 1 : index - 1
        if (next < 0) search.current?.focus()
        else options[Math.min(next, options.length - 1)]?.focus()
      }}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && event.relatedTarget !== launcher.current &&
          !event.currentTarget.contains(event.relatedTarget)) close(false)
      }}
      style={{ position:'fixed', inset:'auto', margin:0, boxSizing:'border-box',
        padding:8, border:'1px solid var(--dsw-alias-border-secondary, color-mix(in srgb, CanvasText 16%, Canvas))',
        borderRadius:'var(--dsw-radius-lg, 12px)', color:'var(--dsw-alias-label-primary, CanvasText)',
        background:'var(--dsw-alias-surface-popover, Canvas)', boxShadow:'var(--dsw-elevation-panel, 0 8px 28px #0003)', fontSize:13 }}>
      <input aria-label="搜索角色" placeholder="搜索角色" ref={search} value={query} onChange={event => {
        const text = event.target.value
        setQuery(text)
        if (!preparing && selected && !searchRoleSummaries(roles, text).includes(selected)) select(undefined)
      }}
        maxLength={128} style={{ display:'block', flex:'none', boxSizing:'border-box', width:'100%', padding:'7px 8px', borderRadius:6,
          border:'1px solid var(--dsw-alias-border-secondary, GrayText)', font:'inherit', color:'inherit', background:'transparent' }} />
      <div data-dshos-role-list="">
      {state === 'loading' ? <p role="status">正在读取角色目录</p> : null}
      {state === 'unavailable' ? <p role="status">角色目录暂不可用 <button type="button" style={control}
        onClick={() => void load()}>重试</button></p> : null}
      {state === 'ready' && !matches.length ? <p role="status">没有匹配的角色</p> : null}
      {state === 'ready' && matches.length ? <ul style={{ margin:'6px 0 0', padding:0, listStyle:'none' }}>
        {matches.map(role => {
          const preview = selected?.id === role.id
          const current = isCurrentRole(role)
          return <li key={role.id}>
            <button type="button" data-dshos-role-option="" aria-label={role.name} aria-describedby={`${panelId}-${role.id}`}
              style={{ ...control, fontWeight:undefined, display:'block', width:'100%', height:'auto', minHeight:28,
                padding:'5px 8px', textAlign:'left', whiteSpace:'normal' }} aria-pressed={preview} aria-current={current || undefined}
              disabled={preparing} onClick={() => select(preview ? undefined : role)}>
              <span style={{ display:'flex', alignItems:'baseline', justifyContent:'space-between', gap:8 }}>
                {role.name}{current || preview ? <span aria-hidden="true" style={{ fontSize:12, fontWeight:600, flex:'none' }}>
                  {current ? '✓ 当前' : '✓ 待确认'}</span> : null}
              </span>
              <span id={`${panelId}-${role.id}`} style={{ display:'block', fontSize:12, fontWeight:400, opacity:.82 }}>{role.description}</span>
            </button>
            {preview ? <section aria-label={role.name} style={{ padding:'0 8px', fontSize:12 }}>
              <p style={{ margin:'6px 0' }}>{role.inputHint}</p>
              <p style={{ margin:'6px 0' }}>{role.expectedOutput}</p>
            </section> : null}
          </li>
        })}
      </ul> : null}
      </div>
      <div data-dshos-role-footer="">
        {notice ? <p role="status" style={{ flexBasis:'100%', margin:'0 0 2px' }}>{notice}</p> : null}
        <button type="button" style={{ ...control, padding:'0 8px' }} onClick={() => close(true)}>取消</button>
        <button type="button" data-dshos-role-confirm="" style={{ ...control, padding:'0 10px' }}
          disabled={!selected || isCurrentRole(selected) || preparing || input?.phase !== 'plain' || !inputActions}
          onClick={() => { if (selected) void insert(selected) }}>{preparing ? '正在准备…' : '使用此角色'}</button>
      </div>
    </div>
  </>
}
