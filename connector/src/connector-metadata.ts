/** Connector release and exact upstream compatibility metadata. */
export const CONNECTOR_VERSION = '0.3.8'
// Historical protocol baseline, retained for existing diagnostic consumers.
export const SUPPORTED_DSH_VERSION = '0.1.1-rc.2'
export const SUPPORTED_DSH_VERSIONS = ['0.1.1-rc.2', '0.1.5-rc.1', '0.1.6-alpha.1', '0.1.7-alpha.2', '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5'] as const
export const LATEST_SUPPORTED_DSH_VERSION = '0.3.0-rc.5'

// Host APIs are versioned independently of the connector and of the upgrade protocol.
export function isDsh030Host(version: string): boolean {
  return version === '0.3.0-rc.1' || version === '0.3.0-rc.2' || version === '0.3.0-rc.3' || version === '0.3.0-rc.4' || version === '0.3.0-rc.5'
}

export function supportsGuardedSessions(version: string): boolean {
  return version === '0.2.2-rc.5' || isDsh030Host(version)
}

export const SUPPORTED_DSH_COMMIT = 'b150a551b8d465e31e418e1b2eaf5e79bbb7d28e'

export const CONNECTOR_METADATA = Object.freeze({
  name: 'DSHOS Link Connector',
  packageName: '@dshos-link/connector',
  version: CONNECTOR_VERSION,
  supportedDshVersion: SUPPORTED_DSH_VERSION,
  supportedDshCommit: SUPPORTED_DSH_COMMIT,
  supportedDshVersions: SUPPORTED_DSH_VERSIONS,
  latestSupportedDshVersion: LATEST_SUPPORTED_DSH_VERSION,
})
