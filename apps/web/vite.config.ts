import { defineConfig } from 'vitest/config';

const proxyTarget = process.env['API_PROXY_TARGET'] || 'http://127.0.0.1:4000';
const v1Proxy = {
  '/v1': {
    target: proxyTarget,
    changeOrigin: true,
  },
};

export default defineConfig({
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
