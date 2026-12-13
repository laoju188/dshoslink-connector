import type { ArtifactSource } from './artifact-source.js'

type Block = ArtifactSource['blocks'][number]
export interface ArtifactTextRun { readonly text: string; readonly bold?: true }

export function artifactTextRuns(value: string): ArtifactTextRun[] {
  const runs: ArtifactTextRun[] = []
  let start = 0
  for (const match of value.matchAll(/\*\*([^*\r\n]{1,160})\*\*/gu)) {
    if (!match[1]?.trim()) continue
    if (match.index > start) runs.push({ text: value.slice(start, match.index) })
    runs.push({ text: match[1], bold: true })
    start = match.index + match[0].length
  }
  if (start < value.length) runs.push({ text: value.slice(start) })
  return runs
}

export function artifactPlainText(value: string): string {
  return artifactTextRuns(value).map(run => run.text).join('')
}

/** The renderer and the summary use the same code point boundaries. */
export function artifactParagraphRows(value: string, modern: boolean): ArtifactTextRun[][] {
  const text = value.replace(/\s+/gu, ' ').trim()
  const runs = modern ? artifactTextRuns(text) : [{ text }]
  const limit = modern ? 320 : 640
  const rows: ArtifactTextRun[][] = []
  let left = 0
  for (const run of runs) {
    const characters = Array.from(run.text)
    for (let index = 0; index < characters.length;) {
      if (left === 0) {
        rows.push([])
        left = limit
      }
      const cut = Math.min(index + left, characters.length)
      rows.at(-1)!.push({ ...run, text: characters.slice(index, cut).join('') })
      left -= cut - index
      index = cut
    }
  }
  return rows
}

function rowCount(block: Block, paragraph: readonly ArtifactTextRun[][]): number {
  switch (block.kind) {
    case 'heading': return 1
    case 'paragraph': return paragraph.length
    case 'list': return block.items.length
    case 'table': return block.rows.length
    case 'chart': return block.points.length
  }
}

export function artifactSummaryRowCount(source: ArtifactSource, modern: boolean): number {
  return source.blocks.reduce((total, block) =>
    total + rowCount(block, block.kind === 'paragraph' ? artifactParagraphRows(block.text, modern) : []), 1)
}

/** Repeated table and chart headings belong to whichever page contains the corresponding rows. */
export function artifactPageBlocks(source: ArtifactSource, start: number, count: number, modern: boolean): Block[] {
  const result: Block[] = []
  const end = start + count
  // The title is the first logical row. Consumers already read it as the title.
  let cursor = 1
  for (const block of source.blocks) {
    if (cursor >= end) break
    const paragraph = block.kind === 'paragraph' ? artifactParagraphRows(block.text, modern) : []
    const length = rowCount(block, paragraph)
    const from = Math.max(0, start - cursor), to = Math.min(length, end - cursor)
    cursor += length
    if (from >= to) continue
    switch (block.kind) {
      case 'heading': result.push(block); break
      case 'paragraph': result.push({ kind: 'paragraph',
        text: paragraph.slice(from, to).flat().map(run => run.text).join('').trim() }); break
      case 'list': result.push({ ...block, items: block.items.slice(from, to) }); break
      case 'table': result.push({ ...block, rows: block.rows.slice(from, to) }); break
      case 'chart': result.push({ ...block, points: block.points.slice(from, to) }); break
    }
  }
  return result
}
