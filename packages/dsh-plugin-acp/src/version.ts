import { createRequire } from 'node:module'

export const pluginVersion: string = createRequire(import.meta.url)('../package.json').version
