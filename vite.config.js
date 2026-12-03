import { defineConfig } from 'vite';

const tgmBusProxy = {
  '/api/tgm-buses': {
    target: 'https://live.transportlocal.ro',
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/api\/tgm-buses/, '/journeys.json'),
  },
};

export default defineConfig({
  worker: { format: 'es' },
  build: { target: 'es2022' },
  server: { proxy: tgmBusProxy },
  preview: { proxy: tgmBusProxy },
});
