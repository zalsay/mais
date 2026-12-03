import { readFile, writeFile } from 'node:fs/promises'
import ts from 'typescript'

const root = new URL('../', import.meta.url)
const { name } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))

// DSH serves /client as a classic script. Resolve React through the host's
// module table so our hooks share the plugin page's renderer.
const source = await readFile(new URL('src/connection-settings.tsx', root), 'utf8')
const { outputText } = ts.transpileModule(source, {
  fileName: 'connection-settings.tsx',
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
})
await writeFile(new URL('dist/client.js', root),
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => {\n`
  + 'const module = { exports: {} }; const exports = module.exports;\n'
  + outputText + 'return module.exports;\n} });\n')
