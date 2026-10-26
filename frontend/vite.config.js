import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev the API is proxied so the session cookie is same-origin (no CORS, SameSite=Lax works).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': process.env.VITE_PROXY_TARGET || 'http://localhost:4300' } },
  test: { environment: 'jsdom', globals: true, setupFiles: './src/test/setup.js', css: false },
});
