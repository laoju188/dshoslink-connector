export const RELAY_AUTO_GRANT_HEADER = 'X-Dshos-Relay-Grant-Ms'

/** Only the caller that validated the HTTPS ticket may construct this lease. */
export function relayAutoGrant(header: string | null, startMonotonic: number, startWall: number,
  monotonic: () => number, wall: () => number): (() => number) | undefined {
  if (!header || !/^[1-9][0-9]{0,7}$/u.test(header)) return
  const ceiling = Number(header)
  if (ceiling > 14_400_000 || !Number.isFinite(startMonotonic) || !Number.isFinite(startWall) ||
      startMonotonic < 0 || startWall < 0) return
  let priorMonotonic = startMonotonic, priorWall = startWall, ended = false
  function remaining() {
    if (ended) return 0
    const nextMonotonic = monotonic(), nextWall = wall()
    if (!Number.isFinite(nextMonotonic) || !Number.isFinite(nextWall) || nextMonotonic < priorMonotonic || nextWall < priorWall) {
      ended = true
      return 0
    }
    priorMonotonic = nextMonotonic
    priorWall = nextWall
    const ms = Math.floor(ceiling - Math.max(nextMonotonic - startMonotonic, nextWall - startWall))
    if (ms <= 0) ended = true
    return ended ? 0 : ms
  }
  return remaining() > 0 ? remaining : undefined
}
