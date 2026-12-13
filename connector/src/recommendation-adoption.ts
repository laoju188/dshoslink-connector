export const MAX_RECOMMENDATION_LENGTH = 800
export const LEGACY_PHONE_RECOMMENDATION_LENGTH = 200

export interface RecommendationOrigin {
  readonly ownerScope: string
  readonly workspaceId: string
  readonly sessionId: string
  readonly turnId: string
  readonly model: string
  readonly settingsRevision: number
}

export function sameRecommendationOrigin(a: RecommendationOrigin, b: RecommendationOrigin): boolean {
  return a.ownerScope === b.ownerScope && a.workspaceId === b.workspaceId && a.sessionId === b.sessionId
    && a.turnId === b.turnId && a.model === b.model && a.settingsRevision === b.settingsRevision
}

interface InputActions<Span> {
  captureInsertion(): Span
  insertText(text: string, span: Span): boolean
}

export interface RecommendationDraft<Span> {
  readonly origin: RecommendationOrigin
  readonly actions: InputActions<Span>
  readonly viewGeneration: string
  readonly draftRevision: number
  // A native scope may report true only with a reliable empty draft, idle IME
  // and no attachments, references, recording, role or result label.
  readonly acceptsRecommendation: boolean
}

export interface Recommendation {
  readonly id: string
  readonly origin: RecommendationOrigin
  readonly text: string
}

/** An offer is display-only until the user accepts it through the original editor. */
export function captureRecommendation<Span>(suggestion: Recommendation,
  readDraft: () => RecommendationDraft<Span> | undefined) {
  const draft = readDraft()
  if (!draft?.acceptsRecommendation || !sameRecommendationOrigin(suggestion.origin, draft.origin)
    || suggestion.text.trim().length === 0 || suggestion.text.length > MAX_RECOMMENDATION_LENGTH) return
  const origin = { ...draft.origin }
  const { viewGeneration, draftRevision, actions } = draft
  const { id, text } = suggestion
  const span = actions.captureInsertion()
  let adopted = false
  return async (onlineCheck: (suggestionId: string, origin: RecommendationOrigin, signal: AbortSignal) => Promise<boolean>,
    signal: AbortSignal): Promise<boolean> => {
    try {
      if (adopted || signal.aborted || !await onlineCheck(id, origin, signal)) return false
      const current = readDraft()
      if (adopted || signal.aborted || !current?.acceptsRecommendation || current.actions !== actions
        || current.viewGeneration !== viewGeneration || current.draftRevision !== draftRevision
        || !sameRecommendationOrigin(current.origin, origin)) return false
      // The SDK action is synchronous and guards the captured editor revision.
      adopted = actions.insertText(text, span)
      return adopted
    } catch {
      return false
    }
  }
}
