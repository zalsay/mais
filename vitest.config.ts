import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@dsh-hub/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@dsh-hub/dsh-plugin-acp': resolve(__dirname, 'packages/dsh-plugin-acp/src/index.ts'),
      '@dsh-hub/hub-server': resolve(__dirname, 'packages/hub-server/src/index.ts'),
      '@dsh-hub/muse-agent-acp': resolve(__dirname, 'packages/muse-agent-acp/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/tests/**/*.spec.ts'],
    testTimeout: 15000,
  },
})
