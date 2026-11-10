import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev the API is proxied so the session cookie is same-origin (no CORS, SameSite=Lax works).
// Production is served from https://spidercrm.in/renewalmanage; dev stays at the root.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/subscriptionmanagement/' : '/',
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': process.env.VITE_PROXY_TARGET || 'http://localhost:4300' } },
  test: { environment: 'jsdom', globals: true, setupFiles: './src/test/setup.js', css: false },
}));
