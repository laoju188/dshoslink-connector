import sharp from 'sharp'
import type { ArtifactSource } from './artifact-source.js'
import { artifactLegacyTemplateVersion, artifactTemplateVersion, supportedArtifactTemplate } from './artifact-template.js'
import { artifactParagraphRows, type ArtifactTextRun } from './artifact-summary.js'

export { artifactLegacyTemplateVersion, artifactTemplateVersion, supportedArtifactTemplate }
export const artifactPage = { width: 960, height: 1200, maxBytes: 4 * 1024 * 1024, maxPages: 20 } as const
const margin = 64
const contentWidth = artifactPage.width - 2 * margin
const contentHeight = artifactPage.height - 2 * margin
interface Paint { input: Buffer; left: number; top: number }
interface Row { height: number; paint: Paint[] }
interface SectionStart { piece: number; top: number }

export class ArtifactLayoutError extends Error {}

function escapeText(value: string): string {
  return value.replace(/[&<>]/g, character => character === '&' ? '&amp;' : character === '<' ? '&lt;' : '&gt;')
}

const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' })

function keepChineseWords(value: string): string {
  // Keep short quoted phrases and compound terms that ICU splits in two.
  const indivisible = /(“[^“”\n]{1,12}”|‘[^‘’\n]{1,12}’|「[^「」\n]{1,12}」|《[^《》\n]{1,12}》|预计算表|预混盐|盐值|哈希|储物柜)/u
  const joinWord = (word: string) => Array.from(word).join('\u2060')
  const parts = value.split(indivisible)
  return parts.map((part, index) => index % 2 ? joinWord(part) :
    Array.from(chineseWords.segment(part), ({ segment }) =>
      /^[\p{Script=Han}]{2,12}$/u.test(segment) ? joinWord(segment) : segment).join('')
    ).join('')
    .replace(/([^\s\u2060])([，。！？、；：）】》」”’])/gu, '$1\u2060$2')
    .replace(/([（【《「“‘])([^\s\u2060])/gu, '$1\u2060$2')
}

// The font path comes from the host configuration. Source content supplies no
// font, markup, URLs, or drawing operations.
async function glyphs(value: string | readonly ArtifactTextRun[], width: number, size: number, color: string, fontfile: string,
  modern = false, bold = false, leading = 12) {
  const escapedText = (text: string) => escapeText(modern ? keepChineseWords(text) : text)
  const text = typeof value === 'string' ? modern
    ? value.split('\n').map(line => escapedText(line.replace(/\s+/gu, ' ').trim())).join('\n')
    : escapedText(value.replace(/\s+/gu, ' ').trim()) : value.map(run => {
    const escaped = escapedText(run.text)
    return run.bold ? `<b>${escaped}</b>` : escaped
  }).join('')
  const image = await sharp({ text: { text: `<span foreground="${color}"${bold ? ' weight="bold"' : ''}>${text}</span>`, width,
    font: `Microsoft YaHei ${size}`, fontfile, rgba: true,
    wrap: modern ? 'word-char' : 'char', ...(modern ? { spacing: leading } : {}) } }).png().toBuffer({ resolveWithObject: true })
  if (image.info.width > width || image.info.height > contentHeight || image.info.height < 1) {
    throw new ArtifactLayoutError('artifact_text_does_not_fit')
  }
  return image
}

async function modernRow(value: string | readonly ArtifactTextRun[], size: number, fontfile: string, color: string,
  top: number, bottom: number, bold = false, leading = 12): Promise<Row> {
  const text = await glyphs(value, contentWidth - 16, size, color, fontfile, true, bold, leading)
  return { height: text.info.height + top + bottom, paint: [{ input: text.data, left: 8, top }] }
}

async function modernTitle(value: string, fontfile: string): Promise<Row> {
  const length = Array.from(value).length
  const size = length <= 24 ? 53 : length <= 43 ? 46 : 44
  return modernRow(value, size, fontfile, '#112D44', 12, 34, true)
}

async function textRow(value: string, size: number, fontfile: string, color = '#17304A'): Promise<Row> {
  const text = await glyphs(value, contentWidth, size, color, fontfile)
  return { height: text.info.height + 16, paint: [{ input: text.data, left: 0, top: 5 }] }
}

async function rectangle(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer()
}

async function cells(values: readonly string[], header: boolean, fontfile: string): Promise<Row> {
  const width = Math.floor(contentWidth / values.length)
  const parts = await Promise.all(values.map(value => glyphs(value, width - 24, 18, header ? '#183F65' : '#22364A', fontfile)))
  const height = Math.max(...parts.map(part => part.info.height)) + 22
  if (height > contentHeight) throw new ArtifactLayoutError('artifact_table_row_does_not_fit')
  const paint: Paint[] = [{ input: await rectangle(width * values.length, height - 1, header ? '#DBE9F4' : '#EDF2F7'), left: 0, top: 0 }]
  parts.forEach((part, index) => paint.push({ input: part.data, left: index * width + 12, top: 10 }))
  return { height, paint }
}

async function *rows(source: ArtifactSource, fontfile: string, modern: boolean):
  AsyncGenerator<{ row: Row; header?: Row; sectionStart?: true }> {
  const compact = modern && source.blocks.length <= 5 && source.blocks.every(block => block.kind === 'heading' || block.kind === 'paragraph') &&
    source.blocks.reduce((total, block) => total + ('text' in block ? Array.from(block.text).length : 0), 0) <= 220
  const longTitle = Array.from(source.title).length > 43
  const bodySize = compact ? (longTitle ? 38 : 40) : 34
  yield { row: modern ? await modernTitle(source.title, fontfile) : await textRow(source.title, 32, fontfile) }
  for (const block of source.blocks) {
    switch (block.kind) {
      case 'heading':
        yield { sectionStart: true, row: modern ? await modernRow(block.text, compact && !longTitle ? 36 : 32, fontfile, '#214A6A', 12, 12, true)
          : await textRow(block.text, 24, fontfile, '#2B557B') }
        break
      case 'paragraph': {
        for (const row of artifactParagraphRows(block.text, modern)) {
          yield { row: modern ? await modernRow(row, bodySize, fontfile, '#23374A', 4, compact ? 32 : 20, false, compact ? 16 : 12)
            : await textRow(row.map(run => run.text).join(''), 21, fontfile) }
        }
        break
      }
      case 'list':
        for (const item of block.items) yield { row: await textRow(`• ${item}`, 20, fontfile) }
        break
      case 'table': {
        const header = await cells(block.columns, true, fontfile)
        for (const row of block.rows) yield { row: await cells(row, false, fontfile), header }
        break
      }
      case 'chart': {
        const header = await textRow(block.title, 23, fontfile, '#2B557B')
        const min = Math.min(0, ...block.points.map(point => point.value))
        const max = Math.max(0, ...block.points.map(point => point.value))
        const barWidth = 384, start = contentWidth - barWidth
        const axis = Math.round(-min / (max - min || 1) * (barWidth - 1))
        for (const point of block.points) {
          const label = await glyphs(`${point.label}  ${String(point.value)} ${block.unit}`, start - 32, 18, '#22364A', fontfile)
          const height = Math.max(30, label.info.height + 12)
          const end = Math.round((point.value - min) / (max - min || 1) * (barWidth - 1))
          const paint: Paint[] = [{ input: label.data, left: 0, top: 5 },
            { input: await rectangle(barWidth, 18, '#E5EDF4'), left: start, top: 6 }]
          if (end !== axis) paint.push({ input: await rectangle(Math.abs(end - axis), 18, '#346B97'), left: start + Math.min(axis, end), top: 6 })
          paint.push({ input: await rectangle(1, 20, '#203A54'), left: start + axis, top: 5 })
          yield { row: { height, paint }, header }
        }
        break
      }
    }
  }
}

export interface RenderedArtifactPage { readonly png: Buffer; readonly rowCount: number }

async function spaceShortPage(paint: Paint[], used: number, starts: readonly SectionStart[]): Promise<Paint[]> {
  const spare = contentHeight - used
  const titleGap = Math.min(92, Math.floor(spare * 0.21))
  const sectionGap = starts.length > 1 ? Math.min(66, Math.floor((spare * 0.34 - titleGap) / (starts.length - 1))) : 0
  const extra = titleGap + sectionGap * (starts.length - 1)
  const move = Math.round((spare - extra) * 0.47)
  let offset = move, index = 0
  const layers = paint.map((piece, pieceIndex) => {
    if (starts[index]?.piece === pieceIndex) {
      offset += index === 0 ? titleGap : sectionGap
      index++
    }
    return { ...piece, top: piece.top + offset }
  })
  layers.push({ input: await rectangle(contentWidth - 16, 2, '#CAD7E3'), left: margin + 8,
    top: starts[0]!.top + margin + move + Math.floor(titleGap / 2) })
  return layers
}

/** Measure once. The same cut that ends the raster page ends its logical row range. */
export async function *renderArtifactPages(source: ArtifactSource, fontfile: string, templateVersion: string): AsyncGenerator<RenderedArtifactPage> {
  if (!supportedArtifactTemplate(templateVersion)) throw new ArtifactLayoutError('artifact_template')
  const modern = templateVersion === artifactTemplateVersion
  let paint: Paint[] = []
  let sectionStarts: SectionStart[] = []
  let used = 0, count = 0, rowCount = 0
  let lastHeader: Row | undefined
  const add = (row: Row) => {
    for (const piece of row.paint) paint.push({ ...piece, left: piece.left + margin, top: piece.top + margin + used })
    used += row.height
  }
  const finish = async (last = false) => {
    if (++count > artifactPage.maxPages) throw new ArtifactLayoutError('artifact_page_limit')
    const short = modern && last && count === 1 && used < contentHeight * 0.68 && sectionStarts.length > 0
    const layers = short ? await spaceShortPage(paint, used, sectionStarts) : paint
    const png = await sharp({ create: { width: artifactPage.width, height: artifactPage.height, channels: 4,
      background: modern ? '#FBFCFE' : '#F7FAFD' } })
      .composite(layers).png().toBuffer()
    if (png.byteLength > artifactPage.maxBytes) throw new ArtifactLayoutError('artifact_png_size')
    const page = { png, rowCount }
    paint = []
    sectionStarts = []
    used = 0
    rowCount = 0
    lastHeader = undefined
    return page
  }
  for await (const { row, header, sectionStart } of rows(source, fontfile, modern)) {
    if (row.height + (header?.height ?? 0) > contentHeight) throw new ArtifactLayoutError('artifact_row_does_not_fit')
    if (used + row.height + (header !== lastHeader ? header?.height ?? 0 : 0) > contentHeight) yield await finish()
    if (modern && (rowCount === 1 || sectionStart)) sectionStarts.push({ piece: paint.length, top: used })
    if (header && header !== lastHeader) add(header)
    add(row)
    rowCount++
    lastHeader = header
  }
  if (used) yield await finish(true)
}

export async function validateArtifactPage(bytes: Buffer): Promise<void> {
  if (bytes.byteLength < 1 || bytes.byteLength > artifactPage.maxBytes) throw Error('artifact_png_size')
  const png = sharp(bytes, { limitInputPixels: artifactPage.width * artifactPage.height, failOn: 'warning' })
  const meta = await png.metadata()
  if (meta.format !== 'png' || meta.width !== artifactPage.width || meta.height !== artifactPage.height || (meta.pages ?? 1) !== 1) {
    throw Error('artifact_png_format')
  }
  await png.raw().toBuffer()
}
