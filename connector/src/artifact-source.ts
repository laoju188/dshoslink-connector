import { z } from 'zod'

export const maxArtifactSourceBytes = 64 * 1024
export { artifactLegacyTemplateVersion, artifactTemplateVersion } from './artifact-template.js'
const unsafeText = /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|data|file):|\b[a-z]:[\\/]|\\\\|(?:^|\s)(?:\.{0,2}\/|~\/)|\burl\s*\(|@import\b)/iu
const text = (limit: number) => z.string().min(1).max(limit).refine(value => value.trim().length > 0 && !unsafeText.test(value))

const table = z.strictObject({
  kind: z.literal('table'), columns: z.array(text(80)).min(1).max(6),
  rows: z.array(z.array(text(240)).min(1).max(6)).min(1).max(20),
}).refine(value => value.rows.every(row => row.length === value.columns.length))

const chart = z.strictObject({
  kind: z.literal('chart'), title: text(100), unit: text(24),
  points: z.array(z.strictObject({ label: text(80), value: z.number().min(-1e12).max(1e12),
    factId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) })).min(1).max(24),
})

const schema = z.strictObject({
  protocolVersion: z.literal(1), title: text(120), blocks: z.array(z.union([
    z.strictObject({ kind: z.literal('heading'), text: text(120) }),
    z.strictObject({ kind: z.literal('paragraph'), text: text(1600) }),
    z.strictObject({ kind: z.literal('list'), items: z.array(text(320)).min(1).max(16) }), table, chart,
  ])).min(1).max(24),
})

export type ArtifactSource = z.infer<typeof schema>
export type VerifyArtifactFact = (factId: string, label: string, value: number, unit: string) => boolean

// Check the JSON structure before object construction, while accepting legal
// whitespace from the model. Schema validation below owns content limits.
function hasUniqueMembers(json: string): boolean {
  const token = /[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/y
  const next = () => token.exec(json)?.[1]
  const value = (first: string | undefined, depth: number): boolean => {
    if (depth > 8 || first === undefined) return false
    if (first === '{') {
      const seen = new Set<string>()
      let name = next()
      if (name === '}') return true
      while (name?.startsWith('"')) {
        const decoded = JSON.parse(name) as string
        if (seen.has(decoded) || next() !== ':' || !value(next(), depth + 1)) return false
        seen.add(decoded)
        const delimiter = next()
        if (delimiter === '}') return true
        if (delimiter !== ',') return false
        name = next()
      }
      return false
    }
    if (first === '[') {
      let item = next()
      if (item === ']') return true
      while (value(item, depth + 1)) {
        const delimiter = next()
        if (delimiter === ']') return true
        if (delimiter !== ',') return false
        item = next()
      }
      return false
    }
    return !['}', ']', ',', ':'].includes(first)
  }
  return value(next(), 0) && /^[ \t\r\n]*$/.test(json.slice(token.lastIndex))
}

export function decodeArtifactSource(bytes: Uint8Array): ArtifactSource | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > maxArtifactSourceBytes) return
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (!hasUniqueMembers(raw)) return
    const parsed = schema.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
  } catch {
    // Invalid data keeps the original answer and never asks the model to retry.
  }
}

export function validatedArtifactSource(bytes: Uint8Array, verifyFact: VerifyArtifactFact): ArtifactSource | undefined {
  const source = decodeArtifactSource(bytes)
  if (source?.blocks.every(block => block.kind !== 'chart'
    || block.points.every(point => verifyFact(point.factId, point.label, point.value, block.unit)))) return source
}
