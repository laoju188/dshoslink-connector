import type { ArtifactSource } from './artifact-source.js'
import { artifactPlainText } from './artifact-summary.js'

/** Only a declared response prefix can be treated as a display marker. */
export function artifactOpeningMarker(question: string, answer: string): string | undefined {
  const explicit = /(?:^|\n)[\t ]*(?:Start with (?:the )?(?:test|validation) marker |先输出测试标记[\t ]*)([A-Z][A-Z0-9_-]{2,31})(?=[\s，。,:.!])/u
  const fixture = /(?:^|\n)[\t ]*Start with ((?:ROLE|TEST|CASE)\d{2,10}) and (?:explain|describe|summarize)\b/u
  const marker = (explicit.exec(question) ?? fixture.exec(question))?.[1]
  if (!marker || !answer.startsWith(marker + ' ') || answer.slice(marker.length + 1).includes(marker)) return
  return marker
}

export function artifactExactTitleRequested(requirement: string): boolean {
  return /(?:^|[.!?]\s+)(?:please\s+)?(?:keep|preserve)\s+(?:the\s+)?(?:full\s+|exact\s+)?original title\s+(?:exactly|unchanged)\b/iu
    .test(requirement.trim()) ||
    /(?:^|[。！？；]\s*)(?:请)?(?:(?:逐字|原样)保留(?:原|旧)标题|保留(?:原|旧)标题(?:的全文|全文|不变)|(?:不要|请勿)(?:更改|改动)(?:原|旧)标题)/u
      .test(requirement.trim())
}

/** Remove a generic restatement only when the preceding text already gives its full scope. */
function trimTableEcho(value: string): string {
  const plain = artifactPlainText(value)
  if (!/(?:无法|不能|难以)用一张[^，。；！？]{0,14}表[^，。；！？]{1,28}(?:所有|全部)[^，。；！？]{1,18}[，；]/u.test(plain)) return value
  return value.replace(/，单一表(?:难以|不能|无法)覆盖(?=。$)/u, '')
}

export function organizeGeneratedArtifact(source: ArtifactSource,
  options: { readonly openingMarker?: string; readonly exactTitle?: string }): ArtifactSource {
  const title = options.exactTitle ?? source.title
  let previousParagraph: string | undefined
  let opening = true
  const cleaned = source.blocks.flatMap<ArtifactSource['blocks'][number]>(block => {
    // A heading or another kind of block can change what the next paragraph describes.
    if (block.kind !== 'paragraph') {
      previousParagraph = undefined
      return [block]
    }
    if (block.text === previousParagraph) return []
    previousParagraph = block.text
    const marker = opening ? options.openingMarker : undefined
    opening = false
    const withoutPrefix = marker && block.text.startsWith(marker + ' ') ? block.text.slice(marker.length).trimStart() : undefined
    const text = trimTableEcho(withoutPrefix && !/^(?:是|对应|表示|指向|用于标识|作为|is\s|identifies\s|[:：])/iu.test(withoutPrefix)
      ? withoutPrefix : block.text)
    return [{ ...block, text: artifactPlainText(text).trim() ? text : block.text }]
  })
  return { ...source, title, blocks: cleaned }
}
