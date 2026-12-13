import { defineConfig } from 'vite';

export default defineConfig({
  server: { port: 5173, host: true },
  // Rapier's compat build embeds its WASM, so the bundle is ~5 MB (1.8 MB gzipped). That's expected.
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
});
