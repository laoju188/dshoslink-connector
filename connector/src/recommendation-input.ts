import type { RecommendationExchange } from './recommendation-history.js'

type ChoiceStance = 'adopted' | 'declined'
const declineChoice = /(?:不要|别|不想|不希望|不愿意|不打算|不准备|不能|暂不|先不)(?:再|继续)?(?:按|照|用|选|采用|选用|接受|改|换)|(?:不用|不采用|不选|不接受|不考虑|无需|不需要|放弃|拒绝)|^(?:我(?:们)?\s*)?(?:不要|取消)|\b(?:don't|do not|won't|will not)\s+(?:use|choose|accept|follow|change)\b/iu
const tentativeChoice = /(?:^\s*(?:若|如果|假如|要是)|是否|是不是|要不要|能不能|不确定|还没|尚未|[?？]$|\b(?:if i|not sure|should i)\b)/iu
const adoptChoice = /(?:(?:我|我们)(?:已经|已|明确)?(?:选(?!项|完|好(?:了)?(?:以后|之后|后|再)|(?:择|了)?(?:以后|之后|后|再)|一下|哪|什么)|决定用|决定采用|确定用|接受|采用)|(?:那就|就)(?:用|按)|(?:请|可以)(?:用|采用)|(?:按|照)你(?:刚才|之前)?(?:说的|建议的|提的)|\b(?:i've chosen|i (?:choose|decided to use)|let'?s use)\b)/iu

export function userChoiceStance(clause: string): ChoiceStance | undefined {
  if (declineChoice.test(clause)) return 'declined'
  if (!tentativeChoice.test(clause) && adoptChoice.test(clause)) return 'adopted'
}

const optionalLead = /^\s*(?:如果|若|假如|要是|你(?:如果|要是|若|想)|您(?:如果|要是|若|想)|如有需要|有需要|需要的话|另外[,，]|顺便|选好后|我(?:也|还)(?:可以|能|愿意|乐意)|if\b|should you\b)/iu
const selfOffer = /(?:我(?:也|还)?(?:可以|能|愿意|乐意)(?:再|继续|先)?(?:帮|替|给|提供|改|写|做|列|把|换|补|添)|告诉我[^。！？!?\n]{0,42}我再|\bi (?:(?:can|could)(?: also)?) (?:help|write|rewrite|make|add|prepare|draft|give|show|offer)\b)/iu
const conditionalAddition = /^\s*(?:若|如果|要)(?:发|用|采用|换|另写)[^。！？!?\n]{0,24}(?:的话|[，,])[^。！？!?\n]{0,18}(?:可以再|也可以|可以配|可以加)/u
const deliveryOfferQuestion = /^\s*(?:(?:你|您)?(?:要不要|需不需要|想不想|是否需要)\s*(?:让?我)?(?:再|另外|另|也)?(?:(?:给|提供给)(?:你|您)一(?:版|份|条|封|张|段|套)(?!信息|日期|时间)|(?:帮|替)(?:你|您)(?:再|另外|另)?(?:写|改|拟|做|列|起草)|(?:把|将)[^,，。；;!?！？]{1,44}(?:改成|改为|换成|改写|重写)|(?:写|拟|做|改写|重写)一(?:版|份|条|封|张|段|套|个))|\bwould you like me to (?:write|rewrite|draft|make|add)\b)/iu
const preservedLine = /^\s*(?:>|[-*+]\s|\d+[.)、]\s*|[一二三四五六七八九][.)、]\s*|\|)/u

export function projectAssistantReply(reply: string): { evidence: string; offers: string[] } {
  const offers: string[] = []
  let fence: string | undefined
  const evidence = reply.split('\n').map(line => {
    const code = /^\s*(\x60{3,}|~{3,})/u.exec(line)?.[1]
    if (code) {
      if (!fence) fence = code
      else if (code[0] === fence[0] && code.length >= fence.length) fence = undefined
      return line
    }
    if (fence || preservedLine.test(line)) return line
    return (line.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/gu) ?? []).filter(sentence => {
      const offersDelivery = (optionalLead.test(sentence) && selfOffer.test(sentence)) ||
        conditionalAddition.test(sentence) || deliveryOfferQuestion.test(sentence)
      if (!offersDelivery) return true
      offers.push(sentence.trim())
      return false
    }).join('')
  }).join('\n').trim()
  return { evidence, offers }
}

export function recommendationDraftInput(timeline: readonly RecommendationExchange[]) {
  const turns = timeline.map(({ user, assistant, userCutAt }, index) => {
    const { evidence, offers } = projectAssistantReply(assistant)
    return { ...(timeline.length > 1 && index === timeline.length - 1 ? { current: true } : {}),
      user, ...(userCutAt === undefined ? {} : { userExcerpt: true }), assistant: evidence,
      ...(offers.length ? { assistantOffers: offers } : {}) }
  })
  return { input: JSON.stringify({ turns }), userExcerptCount: turns.filter(turn => turn.userExcerpt).length }
}

export interface RecommendationReference {
  readonly turn: number
  readonly start: number
  readonly firstSentenceEnd: number
  readonly text: string
}

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' })
const MAX_USER_REFERENCES_PER_TURN = 16

export function recommendationInput(timeline: readonly RecommendationExchange[]) {
  const references = new Map<string, RecommendationReference>()
  const turns = timeline.map(({ user, assistant, userCutAt }, index) => {
    const turn = index + 1
    let ordinal = 0
    const segment = (piece: string, offset: number, maximum: number, partial?: 'first' | 'last') => {
      const parts = [...sentences.segment(piece)]
      const first = partial === 'first' ? parts.shift() : undefined
      const last = partial === 'last' ? parts.pop() : undefined
      const perGroup = Math.ceil(parts.length / maximum)
      const statements: { id?: string; text: string }[] = first ? [{ text: first.segment }] : []
      for (let index = 0; index < parts.length; index += perGroup) {
        const group = parts.slice(index, index + perGroup)
        const text = group.map(part => part.segment).join('')
        if (!/[\p{L}\p{N}]/u.test(text)) statements.push({ text })
        else {
          const id = 'U' + turn + '.' + ++ordinal
          const start = offset + group[0].index
          references.set(id, { turn, start, firstSentenceEnd: start + group[0].segment.length, text })
          statements.push({ id, text })
        }
      }
      if (last) statements.push({ text: last.segment })
      return statements
    }
    const statements = userCutAt === undefined ? segment(user, 0, MAX_USER_REFERENCES_PER_TURN) : [
      ...segment(user.slice(0, userCutAt), 0, MAX_USER_REFERENCES_PER_TURN / 2, 'last'),
      { text: user.slice(userCutAt, userCutAt + 1) },
      ...segment(user.slice(userCutAt + 1), userCutAt + 1, MAX_USER_REFERENCES_PER_TURN / 2, 'first'),
    ]
    const { evidence, offers } = projectAssistantReply(assistant)
    return { user: statements, ...(userCutAt === undefined ? {} : { userExcerpt: true }),
      assistant: evidence, ...(offers.length ? { assistantOffers: offers } : {}) }
  })
  return { input: JSON.stringify({ turns }), references, userExcerptCount: turns.filter(turn => turn.userExcerpt).length }
}
