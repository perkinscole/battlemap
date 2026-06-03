import { defineConfig } from 'vite';

export default defineConfig({
  base: process.env.GITHUB_PAGES ? '/battlemap/' : '/',
  server: { port: 5173, open: true },
  build: { target: 'es2020' },
});
