import type { RecommendationLegacyReason, RecommendationQualityReason } from './recommendation-quality.js'

export type HistorySource = 'stored' | 'live' | 'current-only'
export type HistoryFallback = 'none' | 'no-prior-turn' | 'stored-unavailable' | 'stored-window-incomplete' |
  'live-unavailable' | 'no-eligible-turn' | 'deadline' | 'scan-limit' | 'stored-size-limit'

export interface RecommendationHistoryObservation {
  readonly source: HistorySource
  readonly fallback: HistoryFallback
  /** Relative to the current turn, which is zero. */
  readonly selectedTurnOffsets: readonly number[]
  readonly inspectedEvents?: number
}

export type RecommendationFormat = 'plain-text' | 'blank'
export type RecommendationInvalidReason = 'stream-multiple-text-blocks' | 'stream-missing-text-block' |
  'stream-tool-output' | 'stream-after-finish' | 'stream-wire-length' | 'stream-unexpected-finish' |
  'format-missing-header' | 'format-extra-fields' | 'format-missing-body' | 'format-fenced' |
  'format-reference' | 'reference-outside-request' | 'format-request' | 'format-request-length' | 'format-extra-structure'

export interface RecommendationStreamObservation extends RecommendationHistoryObservation {
  readonly inputBytes: number
  readonly systemBytes: number
  readonly result: 'suggestion' | 'blank' | 'quality-rejected' | 'empty-stream' | 'invalid' | 'output-limit' | 'refused' | 'failed' | 'timeout' | 'cancelled'
  readonly qualityReason?: RecommendationQualityReason
  readonly legacyRule?: RecommendationLegacyReason
  readonly format?: RecommendationFormat
  readonly invalidReason?: RecommendationInvalidReason
  readonly availableReferenceCount: number
  readonly userExcerptCount: number
  readonly referenceCount?: number
  readonly finish: 'stop' | 'max-tokens' | 'tool-calls' | 'error' | 'aborted' | 'other' | 'missing'
  readonly hasText: boolean
  readonly effortPolicy: 'off' | 'low' | 'default'
  readonly effectiveEffort: 'off' | 'low' | 'high' | 'max' | 'other' | 'unspecified'
}

export type RecommendationFlowObservation = 'no-audience' | 'unavailable' | 'ineligible' | 'budget' | 'preparing' |
  'streaming' | 'prepare-failed' | 'failed' | 'timeout' | 'cancelled' | 'offered' | 'no-offer'

export const recommendationClientStates = ['ready', 'input-state', 'background', 'turn-running', 'editor-missing',
  'editor-blocked', 'view-error', 'stale-view', 'no-offer', 'received', 'rendered', 'render-hidden'] as const
export type RecommendationClientState = typeof recommendationClientStates[number]

export interface RecommendationObserver {
  record(observation: RecommendationStreamObservation): void
}
