import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';

const proxyTarget = process.env['API_PROXY_TARGET'] || 'http://127.0.0.1:4000';
const cryptoShim = fileURLToPath(new URL('./src/import/crypto-shim.ts', import.meta.url));
const browserCrypto: Plugin = {
  name: 'notnote-browser-crypto',
  enforce: 'pre',
  resolveId(source) {
    return source === 'node:crypto' || source === 'crypto' ? cryptoShim : null;
  },
};
const v1Proxy = {
  '/v1': {
    target: proxyTarget,
    changeOrigin: true,
  },
};

export default defineConfig({
  plugins: [browserCrypto],
  oxc: {
    jsx: {
      runtime: 'automatic',
    },
  },
  build: {
    outDir: 'build',
  },
  server: {
    host: '127.0.0.1',
    proxy: v1Proxy,
  },
  preview: {
    host: '127.0.0.1',
    proxy: v1Proxy,
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
