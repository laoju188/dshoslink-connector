export const maxRoleCatalogEntries = 64
export const maxRoleCatalogBytes = 68 * 1024

export interface RoleSummary {
  readonly id: string
  readonly version: string
  readonly name: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly inputHint: string
  readonly expectedOutput: string
}

/** A local picker can search the downloaded catalogue without sending its query. */
export function searchRoleSummaries(catalog: readonly RoleSummary[], query: string): readonly RoleSummary[] {
  const tokens = query.normalize('NFKC').trim().toLowerCase().split(/\s+/u).filter(Boolean)
  if (!tokens.length) return catalog
  return catalog.filter(role => {
    const text = [role.name, role.description, ...role.keywords].join(' ').normalize('NFKC').toLowerCase()
    return tokens.every(token => text.includes(token))
  })
}
