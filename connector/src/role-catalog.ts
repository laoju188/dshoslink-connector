import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { openPrivateDatabase, writeTransaction } from './private-sqlite.js'
import { maxRoleCatalogBytes, maxRoleCatalogEntries, type RoleSummary } from './role-summary.js'
export { searchRoleSummaries, type RoleSummary } from './role-summary.js'

const roleIds = ['product-requirements', 'design-review', 'technical-explainer', 'copy-editor',
  'information-organizer', 'test-design', 'applied-cryptography'] as const
const label = z.string().trim().min(1).max(256)
const fields = z.object({
  name: label, description: label,
  keywords: z.array(label).min(1).max(24), inputHint: label, expectedOutput: label,
  instructions: z.array(z.string().trim().min(1).max(2048)).min(1).max(16),
})
const configId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(64)
const roleSchema = fields.extend({
  id: configId, version: z.string().regex(/^[1-9][0-9]{0,8}$/),
}).strict()
const expertConfig = z.strictObject({
  schemaVersion: z.literal(1),
  experts: z.array(fields.partial().extend({ id: configId }).strict()).max(maxRoleCatalogEntries),
})
type RoleContent = z.infer<typeof roleSchema>

export function roleInstruction(catalog: ReturnType<typeof loadRoleCatalog>, id: string, version: string): string | undefined {
  const role = catalog.summaries.find(item => item.id === id && item.version === version)
  const instructions = catalog.resolve(id, version)
  if (!role || !instructions) return
  return [`请按「${role.name}」的角色处理以下请求。`, ...instructions, '以下是我的请求：'].join('\n') + '\n\n'
}

function bundledRoles(directory: URL) {
  return roleIds.map(id => {
    const content = roleSchema.parse(JSON.parse(readFileSync(new URL(id + '.json', directory), 'utf8')))
    if (content.id !== id) throw Error('role_catalog_id_mismatch')
    return content
  })
}

function catalogOf(contents: readonly RoleContent[]) {
  const roles = contents.map(content => {
    const { instructions, keywords, ...fields } = content
    return { summary: Object.freeze({ ...fields, keywords: Object.freeze(keywords) }),
      instructions: Object.freeze(instructions) }
  })
  const summaries: readonly RoleSummary[] = Object.freeze(roles.map(role => role.summary))
  return Object.freeze({
    summaries,
    resolve(id: string, version: string) {
      return roles.find(role => role.summary.id === id && role.summary.version === version)?.instructions
    },
  })
}

// A caller-supplied role ID is never interpreted as a path.
export function loadRoleCatalog(directory = new URL('../roles/', import.meta.url)) {
  return catalogOf(bundledRoles(directory))
}

const maxConfigBytes = 512 * 1024
const minCustomRevision = 100_000_000
const maxCustomRevision = 999_999_999
const revisionLedger = 'expert-revisions-v1.sqlite'
const revisionSchema = `CREATE TABLE expert_revision (
  id TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(id, digest), UNIQUE(id, revision)
);`

function readConfig(path: string): Buffer | undefined {
  const before = lstatSync(path, { throwIfNoEntry: false })
  if (!before) return
  if (!before.isFile() || before.nlink !== 1 || before.size > maxConfigBytes) throw Error('expert_config_file')
  const fd = openSync(path, 'r')
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev ||
      opened.size !== before.size || opened.nlink !== 1) throw Error('expert_config_file')
    const bytes = Buffer.alloc(opened.size + 1)
    const length = readSync(fd, bytes, 0, bytes.length, 0)
    const after = fstatSync(fd)
    if (length !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      after.size !== opened.size) throw Error('expert_config_changed')
    return bytes.subarray(0, length)
  } finally { closeSync(fd) }
}

function sameConfig(before: Buffer | undefined, after: Buffer | undefined): boolean {
  return before === undefined ? after === undefined : after !== undefined && before.equals(after)
}

async function assignRevisions(profile: string, roles: readonly RoleContent[]): Promise<RoleContent[]> {
  if (!roles.length) return []
  const db = await openPrivateDatabase(profile, revisionLedger, revisionSchema)
  try {
    return writeTransaction(db, () => {
      const get = db.prepare('SELECT revision FROM expert_revision WHERE id=? AND digest=?')
      const claim = db.prepare('INSERT OR IGNORE INTO expert_revision (id, digest, revision) VALUES (?,?,?)')
      return roles.map(role => {
        const digest = createHash('sha256').update(JSON.stringify(role)).digest('hex')
        const existing = get.get(role.id, digest)?.revision
        if (typeof existing === 'number') return { ...role, version: String(existing) }
        // The phone accepts at most nine decimal digits. Reserve a range apart
        // from the package's revisions and persist any collision resolution.
        let revision = minCustomRevision + parseInt(digest.slice(0, 8), 16) % (maxCustomRevision - minCustomRevision + 1)
        for (let attempt = 0; attempt < 64; attempt++) {
          if (claim.run(role.id, digest, revision).changes === 1) return { ...role, version: String(revision) }
          revision = revision === maxCustomRevision ? minCustomRevision : revision + 1
        }
        throw Error('expert_revision_unavailable')
      })
    })
  } finally { db.close() }
}

export function createProfileRoleCatalog(profile: string, directory = new URL('../roles/', import.meta.url)) {
  const path = join(profile, 'experts.json')
  let defaults: RoleContent[] | undefined
  let cached: { raw: Buffer | undefined; catalog: ReturnType<typeof catalogOf> } | undefined
  return async () => {
    const raw = readConfig(path)
    const current = () => {
      try { return sameConfig(raw, readConfig(path)) } catch { return false }
    }
    if (cached && sameConfig(raw, cached.raw)) return { catalog: cached.catalog, current }
    const builtIn = defaults ??= bundledRoles(directory)
    const entries = raw === undefined ? [] : expertConfig.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))).experts
    const merged = new Map(builtIn.map(role => [role.id, role]))
    const custom = new Map<string, RoleContent>()
    for (const entry of entries) {
      if (custom.has(entry.id)) throw Error('expert_config_duplicate_id')
      const base = merged.get(entry.id)
      const role = roleSchema.parse({ ...base, ...entry, version: base?.version ?? '1' })
      if (Buffer.byteLength(role.instructions.join('\n')) > 8 * 1024) throw Error('expert_instruction_too_large')
      custom.set(role.id, role)
      merged.set(role.id, role)
    }
    if (merged.size > maxRoleCatalogEntries) throw Error('expert_catalog_too_large')
    // Check the wire limit before persisting new revisions. The final numeric
    // revisions all have nine digits, so this measures the exact reply size.
    const proposed = catalogOf([...merged.values()].map(role => custom.has(role.id)
      ? { ...role, version: String(minCustomRevision) } : role))
    if (Buffer.byteLength(JSON.stringify({ status: 'ok', roles: proposed.summaries })) > maxRoleCatalogBytes) {
      throw Error('expert_catalog_too_large')
    }
    for (const role of await assignRevisions(profile, [...custom.values()])) merged.set(role.id, role)
    if (!current()) throw Error('expert_config_changed')
    const catalog = catalogOf([...merged.values()])
    cached = { raw, catalog }
    return { catalog, current }
  }
}
