import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { registerHostArtifactReads } from './artifact-host-reader.js'
import { createArtifactSessionAuthority, hostServiceIdentity, isArtifactJsonlPersistence,
  type ArtifactIdentityLease } from './artifact-session-authority.js'
import { createProfileRoleCatalog, roleInstruction } from './role-catalog.js'
import { prepareDesktopRole } from './desktop-role-preparation.js'
import { layoutDesktopArtifact } from './desktop-artifact-layout.js'
import { ArtifactGeneration, isArtifactGenerationRequest } from './artifact-generation.js'
import { artifactEditingEnabled } from './artifact-release-policy.js'
import { readArtifactAnswerEvidence } from './artifact-origin.js'
import { SessionTaskContract, type TaskAccess } from './session-task-contract.js'
import { inspectHostTask, readHostTaskAcceptance, type InspectableAgent, type TaskInspectionHost } from './session-task-host.js'
import { readParentTaskEvidence, type ParentTaskPersistence } from './session-task-parent.js'
import { maxTaskTextBytes, SessionTaskReceipts, taskDigest, type SessionTaskIntent, type SessionTaskScope } from './session-task-receipts.js'
import type { SessionTaskSource } from './session-task-service.js'
import { NativeRoleStart } from './role-native-start.js'
import type { ProfileExpertSettings } from './expert-settings.js'

const services = ['remoteAccess', 'connection', 'typertGateway', 'workspaceRegistry', 'sessionPersistence', 'sessions', 'sessionQuery']
type InboxEvents = { on(event: 'agent/inbox/inserted',
  listener: (event: { agent: InspectableAgent; message: unknown }) => void): () => void }

export function registerHostSessionTasks(ctx: Context, profile: string,
  settings?: Pick<ProfileExpertSettings, 'roleRevision' | 'roleAllowed'>): SessionTaskSource {
  let mounted: SessionTaskSource | undefined
  const root = resolve(profile)
  const artifacts = registerHostArtifactReads(ctx, root)
  ctx.inject(services, scope => {
    if (!isArtifactJsonlPersistence(scope.get('sessionPersistence'))) return
    let authority: ReturnType<typeof createArtifactSessionAuthority>
    try { authority = createArtifactSessionAuthority(scope, false, 'dshos-link-session-task-reader') }
    catch { return }
    if (!authority) return
    const sessionAuthority = authority
    const instances = services.map(name => hostServiceIdentity(scope.get(name)))
    const lifetime = new AbortController()
    const live = () => !lifetime.signal.aborted
      && services.every((name, index) => hostServiceIdentity(scope.get(name)) === instances[index])
    const query = scope.get('sessionQuery') as TaskInspectionHost['sessionQuery'] | undefined
    if (typeof query?.readSession !== 'function') { sessionAuthority.close(); return }
    const persistence = scope.get('sessionPersistence') as ParentTaskPersistence
    const sessions = scope.get('sessions') as { flush(session: { readonly id: string }): Promise<boolean> }
    const readParent = async (intent: SessionTaskIntent, parentCreatedAt: number, signal = lifetime.signal) => {
      const agent = (scope.get('agents') as TaskInspectionHost['agents'])?.get(intent.parentSessionId)
      if (!live() || (agent && (agent.session.header.createdAt !== parentCreatedAt ||
        typeof sessions?.flush !== 'function' || !await sessions.flush(agent.session)))) return
      if (live()) return readParentTaskEvidence(persistence, intent, parentCreatedAt, signal)
    }
    const nativeRoles = new NativeRoleStart(scope)
    let ledger: Promise<SessionTaskReceipts> | undefined
    const receipts = () => {
      if (ledger) return ledger
      const opening = SessionTaskReceipts.open(root, async (intent, parentCreatedAt) => intent.execution === 'parent'
        ? (await readParent(intent, parentCreatedAt))?.messageId
        : readHostTaskAcceptance(id => query.readSession(id), intent, parentCreatedAt), id => nativeRoles.inactive(id))
      ledger = opening
      void opening.catch(() => { if (ledger === opening) ledger = undefined })
      return opening
    }
    const readCatalog = createProfileRoleCatalog(root)
    const currentCatalog = () => readCatalog().catch(() => undefined)
    const generation = new ArtifactGeneration(scope, root)
    async function authorize<T extends { workspaceId: string; sessionId: string }>(request: T, identity: ArtifactIdentityLease,
      admittedPrincipal: () => boolean, allowEmptyProjection: boolean, signal?: AbortSignal, resolveDesktopWorkspace = false,
      requireDurableLog: boolean | 'append' = false, timeoutMs = 12_000) {
      const verifiedIdentity: ArtifactIdentityLease = {
        identity: identity.identity,
        assertCurrent() {
          if (!live() || !admittedPrincipal()) throw Error('task_identity_changed')
          identity.assertCurrent()
        },
      }
      const workspaceId = resolveDesktopWorkspace && request.workspaceId === ''
        ? sessionAuthority.workspaceFor(request.sessionId) : request.workspaceId
      if (workspaceId === undefined) return
      const target = { ...request, workspaceId }
      const expiry = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
      const lease = await sessionAuthority.authorize(verifiedIdentity, target, expiry, { allowEmptyProjection, requireDurableLog })
      if (!lease) return
      const current = () => {
        try { lease.assertCurrent(); return true } catch { return false }
      }
      return { verifiedIdentity, target, expiry, lease, current }
    }
    const active: SessionTaskSource = {
      async desktop(request, identity, admittedPrincipal, signal) {
        if (!live()) return { response: { status: 'unavailable' } }
        const role = request.method === 'roles.prepare' || request.method === 'roles.prepared' ||
          request.method === 'roles.serialize' || request.method === 'roles.bind' || request.method === 'roles.sent'
        const grant = await authorize(request, identity, admittedPrincipal, role, signal, true, !role)
        if (!grant) return { response: { status: 'unauthorized' } }
        const { lease, current, expiry } = grant
        if (!role && !artifactEditingEnabled) return { response: { status: 'unavailable' }, canDeliver: current }
        if (request.method === 'artifacts.anchor') {
          const evidence = await readArtifactAnswerEvidence(scope, lease, request, expiry)
          return { response: evidence ? { status: 'anchor', sessionId: lease.sessionId,
            answerMessageId: evidence.anchor.answerMessageId, answerRevision: evidence.display.answerRevision }
            : { status: 'unavailable' }, canDeliver: current }
        }
        if (request.method === 'artifacts.latest') {
          const operationId = await generation.latest(lease, request.answerMessageId)
          return { response: operationId === undefined ? { status: 'unavailable' }
            : { status: 'operation', sessionId: lease.sessionId, answerMessageId: request.answerMessageId, operationId },
          canDeliver: current }
        }
        if (role) {
          const recovery = request.method === 'roles.sent'
          const revision = recovery ? undefined : await settings?.roleRevision()
          const enabled = () => recovery || settings?.roleAllowed(revision) === true
          if (!current() || !enabled()) return { response: { status: 'unavailable' }, canDeliver: current }
          const snapshot = recovery ? undefined : await currentCatalog()
          const available = () => enabled() && (recovery || snapshot?.current() === true)
          if (!current() || !available()) return { response: { status: 'unavailable' }, canDeliver: current }
          const response = await prepareDesktopRole(root, lease, request,
            snapshot?.catalog, persistence, expiry, available)
          return { response, canDeliver: () => current() && available() }
        }
        const response = await layoutDesktopArtifact(scope, root, lease, request, current, expiry)
        return { response, canDeliver: current }
      },
      async execute(request, identity, admittedPrincipal, signal, resolveDesktopWorkspace, stillPaired) {
        if (!live()) return { response: { status: 'unavailable' } }
        const allowEmptyProjection = request.method === 'capabilities' || request.method === 'roles.catalog'
        const grant = await authorize(request, identity, admittedPrincipal, allowEmptyProjection, signal, resolveDesktopWorkspace)
        if (!grant) return { response: { status: 'unauthorized' } }
        const { verifiedIdentity, target, expiry, lease, current } = grant
        const { workspaceId } = lease
        const { accountBindingId, computerId, pairingId } = lease.identity
        const taskScope: SessionTaskScope = { accountBindingId, computerId, bindingId: pairingId,
          workspaceId, parentSessionId: lease.sessionId }
        if (target.method === 'roles.submit' && 'text' in target) {
          const store = await receipts()
          const requestDigest = taskDigest(JSON.stringify([target.method, target.targetId, target.expectedVersion, target.text]))
          const previous = await store.repeat(taskScope, 'role', target.operationId, requestDigest, current, lease.sessionCreatedAt)
          if (previous) return { response: previous, canDeliver: current }
          const revision = await settings?.roleRevision()
          const available = () => settings?.roleAllowed(revision) === true
          if (!current() || !available()) return { response: { status: 'unavailable' }, canDeliver: current }
          const durable = await authorize(target, identity, stillPaired ?? admittedPrincipal,
            false, undefined, false, 'append', 60_000)
          if (!durable || !current()) return { response: { status: 'unauthorized' } }
          if (!available()) return { response: { status: 'unavailable' }, canDeliver: current }
          const model = nativeRoles.selection(durable.lease)
          const snapshot = await currentCatalog()
          const instruction = snapshot && roleInstruction(snapshot.catalog, target.targetId, target.expectedVersion)
          if (!model || !instruction || !snapshot?.current() || !available() || !current()) {
            return { response: { status: 'unavailable' }, canDeliver: current }
          }
          const text = instruction + target.text
          if (Buffer.byteLength(text) > maxTaskTextBytes) return { response: { status: 'invalid' }, canDeliver: current }
          const inputDigest = taskDigest(JSON.stringify([target.targetId, target.expectedVersion,
            model.provider, model.model, model.reasoningEffort ?? '']))
          const response = await store.submit(taskScope, { kind: 'role', operationId: target.operationId, text,
            inputDigest, requestDigest, execution: 'parent', nativeStep: true, parentCreatedAt: lease.sessionCreatedAt }, current,
          nativeRoles.bind(durable.lease, model, text, durable.expiry, () => available() && snapshot.current()))
          return { response, canDeliver: current }
        }
        if (isArtifactGenerationRequest(target)) {
          if (!artifactEditingEnabled) {
            // A stale client can recover a matching admitted request. This path
            // never reserves a row, opens a writer, or calls the model.
            const previous = await generation.repeat(lease, target, current, expiry)
            return { response: previous ?? { status: 'unavailable' }, canDeliver: current }
          }
          const digest = taskDigest(JSON.stringify([target.method, target.targetId, target.expectedVersion, target.text]))
          const previous = await (await receipts()).repeat(taskScope, 'artifact', target.operationId, digest, current)
          if (previous) return { response: previous, canDeliver: current }
          // Request completion or the mobile relay's per-request cleanup does
          // not revoke an already accepted local operation. The original
          // pairing, session lease and deadline still govern the model.
          const durable = await authorize(target, identity, stillPaired ?? admittedPrincipal,
            false, undefined, false, true, 60_000)
          if (!durable || !current()) return { response: { status: 'unauthorized' } }
          const response = await generation.start(durable.lease, durable.target, current, durable.expiry)
          return { response, canDeliver: current }
        }
        if (target.method === 'artifacts.query' || target.method === 'artifacts.stop') {
          const response = await generation.inspect(lease, target.operationId, target.method === 'artifacts.stop', expiry)
          if (response) return { response, canDeliver: current }
        }
        let verifyArtifact: (() => void) | undefined
        const agents = scope.get('agents') as TaskInspectionHost['agents']
        const subagents = scope.get('subagents') as TaskInspectionHost['subagents']
        const controlCurrent = () => current() && hostServiceIdentity(scope.get('agents')) === hostServiceIdentity(agents)
          && hostServiceIdentity(scope.get('subagents')) === hostServiceIdentity(subagents)
        const controller = scope.get('sessionController') as {
          resolveAgent(sessionId: string): Promise<{ agent?: InspectableAgent }>
        } | undefined
        const host: TaskInspectionHost = { sessionQuery: query, agents, subagents,
          readParent: (intent, createdAt) => readParent(intent, createdAt, expiry),
          watchParentInsertion(parent, inserted) {
            const subject = hostServiceIdentity(parent)
            const remove = (scope as unknown as InboxEvents).on('agent/inbox/inserted', ({ agent, message }) => {
              if (hostServiceIdentity(agent) === subject) inserted(message)
            })
            const close = () => { expiry.removeEventListener('abort', close); remove() }
            expiry.addEventListener('abort', close, { once: true })
            return close
          },
          async attachParent(id) {
            const available = () => controlCurrent() && hostServiceIdentity(scope.get('sessionController')) === hostServiceIdentity(controller)
            if (!available() || typeof controller?.resolveAgent !== 'function') return
            const result = await controller.resolveAgent(id)
            if (available()) return result.agent
          },
        }
        const canStop = () => typeof agents?.get === 'function' && typeof subagents?.interrupt === 'function' && controlCurrent()
        const canStopParent = () => typeof agents?.get === 'function' && typeof agents.turnBoundaryOf === 'function' && controlCurrent()
        // Catalogue and existing task controls are independent of new model admission.
        let store: SessionTaskReceipts | undefined
        if (lease.asOfSeq >= 0 && target.method !== 'roles.catalog' && target.method !== 'roles.submit'
          && target.method !== 'artifacts.create' && target.method !== 'artifacts.revise') {
          try { store = await receipts() } catch { /* Directory still works when the receipt ledger is unavailable. */ }
        }
        let legacyArtifactTask = false
        if (target.method === 'capabilities' && !artifactEditingEnabled) {
          try { legacyArtifactTask = store?.hasArtifactHistory(taskScope, lease.sessionCreatedAt) ?? false }
          catch { /* The optional artifact history must not hide the role methods. */ }
        }
        const canReadLegacyTask = artifactEditingEnabled || target.method !== 'capabilities' || legacyArtifactTask
        const roleRevision = allowEmptyProjection ? await settings?.roleRevision() : undefined
        const canChooseRole = () => settings?.roleAllowed(roleRevision) === true
        const snapshot = canChooseRole() ? await currentCatalog() : undefined
        const canReadCatalog = () => canChooseRole() && snapshot?.current() === true
        if (!current()) return { response: { status: 'unauthorized' } }
        const access: TaskAccess = {
          scope: taskScope,
          sessionCreatedAt: lease.sessionCreatedAt,
          isCurrent: current,
          roleCatalog: snapshot ? () => snapshot.catalog.summaries : undefined,
          supported(method) {
            if (method === 'roles.catalog') return canReadCatalog()
            if (method === 'roles.query') return store !== undefined
            if (method === 'artifacts.query') return store !== undefined && canReadLegacyTask
            if (method === 'roles.stop') return store !== undefined && (canStop() || canStopParent())
            if (method === 'artifacts.stop') return store !== undefined && canReadLegacyTask && canStop()
            return false
          },
          inspect(task) {
            if (task.parentCreatedAt !== lease.sessionCreatedAt) return Promise.resolve({ state: 'unknown' })
            return inspectHostTask(host, task, controlCurrent)
          },
          stop(task) {
            if (task.parentCreatedAt !== lease.sessionCreatedAt || !(task.execution === 'parent' ? canStopParent() : canStop())) {
              return Promise.resolve({ state: 'unknown' })
            }
            return inspectHostTask(host, task, controlCurrent, true)
          },
          async result(task) {
            try {
              const reader = await artifacts.openSession(verifiedIdentity, target, expiry)
              const reference = await reader?.taskResult?.(task)
              if (reference && reader && current()) {
                reader.assertCurrent()
                verifyArtifact = () => reader.assertCurrent()
                return reference
              }
            } catch { /* A receipt can still report completion without a readable publication. */ }
          },
        }
        const response = await new SessionTaskContract(store, () => access).execute(target)
        let result = response
        if (target.method === 'capabilities' && response.status === 'ok' && 'methods' in response) {
          const canGenerate = generation.supported(lease)
          const canStopGeneration = canGenerate || generation.hasInFlight(lease)
          // Older phones negotiate even a read by operation ID. Advertise that
          // readback only in the existing operation's own binding and session.
          const legacyGeneration = !artifactEditingEnabled && lease.asOfSeq >= 0 &&
            await generation.hasHistory(lease).catch(() => false)
          const { 'roles.catalog': directory, ...methods } = response.methods
          const roleEnabled = canReadCatalog()
          const canSubmitRole = roleEnabled && store !== undefined && canStopParent() && nativeRoles.selection(lease) !== undefined
          result = { ...response, methods: { ...methods,
            ...(roleEnabled && directory ? { 'roles.catalog': directory } : {}),
            ...(canSubmitRole ? { 'roles.submit': 1 as const } : {}),
            ...(canGenerate ? { 'artifacts.create': 1 as const, 'artifacts.revise': 1 as const } : {}),
            ...(legacyGeneration ? { 'artifacts.query': 1 as const } : {}),
            ...(canStopGeneration ? { 'artifacts.stop': 1 as const } : {}) } }
        }
        return { response: result, canDeliver: () => {
          try { verifyArtifact?.(); return current() && (target.method !== 'roles.catalog' || response.status !== 'ok' || canReadCatalog()) }
          catch { return false }
        } }
      },
    }
    scope.effect(() => {
      mounted = active
      return async () => {
        lifetime.abort()
        nativeRoles.close()
        if (mounted === active) mounted = undefined
        try { sessionAuthority.close() }
        finally { await ledger?.then(store => store.close(), () => undefined) }
      }
    }, 'dshos-link-session-task-access')
  })
  return {
    execute: (request, identity, current, signal, resolveDesktopWorkspace, stillPaired) =>
      mounted?.execute(request, identity, current, signal, resolveDesktopWorkspace, stillPaired)
        ?? Promise.resolve({ response: { status: 'unavailable' } }),
    desktop: (request, identity, current, signal) =>
      mounted?.desktop?.(request, identity, current, signal) ?? Promise.resolve({ response: { status: 'unavailable' } }),
  }
}
