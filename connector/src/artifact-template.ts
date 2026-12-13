export const artifactLegacyTemplateVersion = 'template-1'
export const artifactTemplateVersion = 'template-2'

export const supportedArtifactTemplate = (version: unknown) =>
  version === artifactLegacyTemplateVersion || version === artifactTemplateVersion
