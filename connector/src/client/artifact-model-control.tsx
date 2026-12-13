import { useRef, useState } from 'react'
import type { ArtifactCatalogEntry } from '../artifact-read-contract.js'
import type { TaskResponse, TaskState } from '../session-task-contract.js'
import { newRecommendationOperationId } from './recommendation-setting.js'
import { desktopFeature } from './role-draft.js'
import type { DesktopTaskClient } from './role-catalog-control.js'
import { remoteValue } from './remote-result.js'

interface Scope { sessionId: string; messageId: string }
type Mode = 'artifacts.create' | 'artifacts.revise'
type Operation = { id: string; state: 'running' | 'completed' | 'failed' | 'stopped' | 'unknown' }

const versionKey = (version: ArtifactCatalogEntry) => JSON.stringify([version.artifactId, version.version])

export function ArtifactModelControl({ tasks, scope, versions, refresh }: {
  tasks: DesktopTaskClient; scope: Scope; versions: readonly ArtifactCatalogEntry[]; refresh(): void
}) {
  const [mode, setMode] = useState<Mode>()
  const [baseId, setBaseId] = useState('')
  const [requirement, setRequirement] = useState('')
  const [operation, setOperation] = useState<Operation>()
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const mount = useRef<HTMLSpanElement>(null)
  const base = versions.find(version => versionKey(version) === baseId)
  const settled = !operation || ['completed', 'failed', 'stopped'].includes(operation.state)
  const packet = async (method: string, operationId: string, fields: object = {}) => {
    const reply = remoteValue(await tasks.request(JSON.stringify({ protocolVersion: 1, method, workspaceId: '',
      sessionId: scope.sessionId, operationId, ...fields })))
    if (reply.status !== 200 || reply.body.length > 4096) throw Error('artifact_operation_response')
    return JSON.parse(reply.body) as TaskResponse
  }
  const active = () => mount.current?.isConnected === true
  const matches = (reply: TaskResponse): reply is Extract<TaskResponse, { status: 'accepted' }> & TaskState =>
    reply.status === 'accepted' && reply.messageId === scope.messageId && 'state' in reply

  async function request(method: Mode | 'artifacts.query' | 'artifacts.stop') {
    if (inFlight.current) return
    const create = method === 'artifacts.create'
    const submit = create || method === 'artifacts.revise'
    const text = requirement.trim()
    if (submit && (!settled || !text || new TextEncoder().encode(text).length > 32768 || !create && !base)) return
    if (method === 'artifacts.stop' && !operation) return
    inFlight.current = true
    setBusy(true)
    setNotice('')
    let issued: string | undefined
    try {
      let previousId = operation?.id
      if (!previousId) {
        const latest = await desktopFeature(tasks, 'artifacts.latest', scope, { answerMessageId: scope.messageId })
        if (!active()) return
        if (latest.status === 'operation' && latest.sessionId === scope.sessionId && latest.answerMessageId === scope.messageId) {
          previousId = latest.operationId
          if (submit) {
            const previous = await packet('artifacts.query', previousId)
            if (!active()) return
            if (!matches(previous) || previous.state === 'running' || previous.state === 'unknown') {
              setOperation({ id: previousId, state: matches(previous) ? previous.state : 'unknown' })
              setNotice('请先查回原操作。')
              return
            }
          }
        } else if (!submit) {
          setNotice('本回答暂无可查回的图文操作。')
          return
        }
      }
      const anchor = create ? await desktopFeature(tasks, 'artifacts.anchor', scope, { answerMessageId: scope.messageId }) : undefined
      if (!active()) return
      if (create && (anchor?.status !== 'anchor' || anchor.sessionId !== scope.sessionId || anchor.answerMessageId !== scope.messageId)) {
        setNotice('当前回答尚不可制作图文。')
        return
      }
      const layout = submit ? { targetId: create ? scope.messageId : base!.artifactId,
        expectedVersion: anchor?.status === 'anchor' ? anchor.answerRevision : base!.version, text } : {}
      const operationId = submit ? newRecommendationOperationId() : previousId!
      if (submit) {
        issued = operationId
        setOperation({ id: operationId, state: 'unknown' })
      }
      const result = await packet(method, operationId, layout)
      if (!active()) return
      if (matches(result)) {
        const state = result.state
        setOperation({ id: operationId, state })
        if (submit) { setRequirement(''); setMode(undefined) }
        if (state === 'completed') refresh()
        setNotice(state === 'completed' ? '成果已归入原回答。' : state === 'running' ? '电脑已接收，可以按原号查回。'
          : state === 'stopped' ? '图文任务已停止。' : state === 'failed' ? '图文任务未能生成成果。' : '结果待确认。')
      } else if (submit && ['unauthorized', 'unavailable', 'invalid', 'conflict', 'not-accepted'].includes(result.status)) {
        setOperation(operation)
        setNotice('电脑未接收此操作。请核对会话、模型或所选版本。')
      } else setNotice('结果待确认，请按原操作查回。')
    } catch {
      if (active()) setNotice(issued || operation ? '结果待确认，请按原操作查回。' : '暂时无法核对原回答。')
    } finally {
      inFlight.current = false
      if (active()) setBusy(false)
    }
  }

  return <span ref={mount}>
    <button type="button" disabled={busy || !settled} onClick={() => { setMode('artifacts.create'); setNotice('') }}>按要求制作</button>
    {versions.length ? <button type="button" disabled={busy || !settled} onClick={() => {
      setBaseId(versionKey(versions[0]!)); setMode('artifacts.revise'); setNotice('')
    }}>按要求修改</button> : null}
    {mode ? <span>
      {mode === 'artifacts.revise' ? <label>要修改的版本 <select value={baseId} disabled={busy}
        onChange={event => setBaseId(event.target.value)}>
        {versions.map(version => <option key={versionKey(version)} value={versionKey(version)}>{version.version}</option>)}
      </select></label> : null}
      <label>图文要求 <textarea disabled={busy} maxLength={32768} value={requirement}
        onChange={event => setRequirement(event.target.value)} /></label>
      <button type="button" disabled={busy || !settled || !requirement.trim() || mode === 'artifacts.revise' && !base}
        onClick={() => void request(mode)}>用当前模型生成</button>
      <button type="button" disabled={busy} onClick={() => setMode(undefined)}>返回</button>
    </span> : null}
    <button type="button" disabled={busy} onClick={() => void request('artifacts.query')}>按原号查回</button>
    {operation?.state === 'running' ? <button type="button" disabled={busy}
      onClick={() => void request('artifacts.stop')}>停止图文任务</button> : null}
    {busy || notice ? <span role="status">{busy ? '正在核对图文操作…' : notice}</span> : null}
  </span>
}
