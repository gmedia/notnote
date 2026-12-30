import { defineConfig } from 'vitest/config';

// Large inputs take long on a busy machine. Only a failing test waits this long.
export default defineConfig({ test: { testTimeout: 30_000 } });
