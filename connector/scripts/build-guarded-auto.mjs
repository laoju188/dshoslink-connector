import { build } from 'esbuild'
import { copyFile } from 'node:fs/promises'

// Load the same peer instances used by the official desktop host, even when
// the connector is installed into an independent profile directory.
const exportsByPeer = new Map([
  ['@deepseek-ai/dsh-llm', 'BlockAssembler'],
  ['@deepseek-ai/dsh-tools', 'RUN_CODE_NAME'],
  ['@deepseek-ai/dsh-util-values', 'deepFreeze'],
  ['@deepseek-ai/dsh-permission-presets', 'AUTO_PRESET'],
])
await build({
  entryPoints: ['vendor/guarded-auto/src/index.ts'],
  bundle: true, platform: 'node', target: 'node22', format: 'esm',
  outfile: 'dist/guarded-auto.js',
  plugins: [{
    name: 'desktop-host-peers',
    setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\// }, ({ path }) => ({ path, namespace: 'peer' }))
      build.onLoad({ filter: /.*/, namespace: 'peer' }, ({ path }) => {
        const symbol = exportsByPeer.get(path)
        if (!symbol) throw new Error('Unexpected Auto peer ' + path)
        return { contents: [
          "import { createRequire } from 'node:module'",
          "import { pathToFileURL } from 'node:url'",
          'const url = pathToFileURL(createRequire(process.argv[1]).resolve(' + JSON.stringify(path) + '))',
          'export const { ' + symbol + ' } = await import(url.href)',
          'if (' + symbol + ' === undefined) throw new Error("Missing Auto peer export")',
        ].join('\n') }
      })
    },
  }],
})
await copyFile('vendor/guarded-auto/LICENSE', 'dist/guarded-auto.LICENSE')
