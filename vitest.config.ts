import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@gsm/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@gsm/adapters': path.resolve(__dirname, 'packages/adapters/src/index.ts'),
      '@gsm/discord-bot': path.resolve(__dirname, 'packages/discord-bot/src/index.ts'),
      '@gsm/agent-protocol': path.resolve(__dirname, 'packages/agent-protocol/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});
