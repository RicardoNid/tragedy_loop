import { defineConfig } from 'vite';
import { reviewBuildId } from '../../scripts/review/build-id.mjs';
export default defineConfig({
  define: { 'import.meta.env.VITE_REVIEW_BUILD': JSON.stringify(reviewBuildId()) },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.REVIEW_WEB_PORT ?? 5173),
    strictPort: true,
    proxy: { '/api': `http://127.0.0.1:${process.env.REVIEW_API_PORT ?? 3001}` },
  },
});
