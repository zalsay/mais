import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const monorepoRoot = resolve(pluginRoot, '..', '..')
const protocolDist = join(monorepoRoot, 'packages', 'protocol', 'dist')
const pluginDist = join(pluginRoot, 'dist')
const outDir = resolve(pluginRoot, process.argv[2] || '../web-ui/public/plugins')

if (!existsSync(join(protocolDist, 'index.js'))) {
  throw new Error(`Missing built protocol dist at ${protocolDist}; run pnpm run build first`)
}
if (!existsSync(join(pluginDist, 'index.js')) || !existsSync(join(pluginDist, 'client.js'))) {
  throw new Error(`Missing built plugin dist at ${pluginDist}; run pnpm run build first`)
}

const rawPkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))

const stageRoot = mkdtempSync(join(tmpdir(), 'dsh-plugin-acp-pack-'))
try {
  const stageDist = join(stageRoot, 'dist')
  const stageProtocol = join(stageDist, '_protocol')
  cpSync(pluginDist, stageDist, { recursive: true })
  cpSync(protocolDist, stageProtocol, { recursive: true })

  // Rewrite @dsh-hub/protocol imports inside compiled JS/DTS files to relative ./_protocol/index.js
  for (const file of readdirSync(stageDist)) {
    if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue
    const fullPath = join(stageDist, file)
    const content = readFileSync(fullPath, 'utf8')
    const rewritten = content.replaceAll("'@dsh-hub/protocol'", "'./_protocol/index.js'")
      .replaceAll('"@dsh-hub/protocol"', '"./_protocol/index.js"')
    if (rewritten !== content) {
      writeFileSync(fullPath, rewritten, 'utf8')
    }
  }

  for (const patchFile of ['cordis.patch.yml', 'cordis.headless.patch.yml']) {
    const src = join(pluginRoot, patchFile)
    if (existsSync(src)) {
      cpSync(src, join(stageRoot, patchFile))
    }
  }

  const standaloneDeps = { ...(rawPkg.dependencies ?? {}) }
  delete standaloneDeps['@dsh-hub/protocol']

  const stagedPkg = {
    name: rawPkg.name,
    version: rawPkg.version,
    description: rawPkg.description,
    type: rawPkg.type ?? 'module',
    main: rawPkg.main ?? './dist/index.js',
    types: rawPkg.types ?? './dist/index.d.ts',
    exports: rawPkg.exports,
    files: ['dist', 'cordis.patch.yml', 'cordis.headless.patch.yml'],
    dsh: rawPkg.dsh,
    engines: rawPkg.engines,
    dependencies: standaloneDeps,
    peerDependencies: rawPkg.peerDependencies,
    peerDependenciesMeta: rawPkg.peerDependenciesMeta,
  }
  writeFileSync(join(stageRoot, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n', 'utf8')

  mkdirSync(outDir, { recursive: true })
  const packedName = execFileSync('npm', ['pack', '--pack-destination', outDir], {
    cwd: stageRoot,
    encoding: 'utf8',
  }).trim().split(/\r?\n/).pop()

  const packedPath = join(outDir, packedName)
  const targetName = `dsh-plugin-acp-${rawPkg.version}.tgz`
  const targetPath = join(outDir, targetName)
  if (packedPath !== targetPath) {
    cpSync(packedPath, targetPath)
    rmSync(packedPath, { force: true })
  }
  process.stdout.write(`Packed standalone plugin tarball: ${targetPath}\n`)
} finally {
  rmSync(stageRoot, { recursive: true, force: true })
}
