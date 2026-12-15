import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Vite plugin: suppress benign ws-proxy noise from terminal.
 * Vite 8 logs "ws proxy error: EPIPE/ECONNRESET" via its internal logger
 * (not through proxy.on('error')), so we intercept process.stderr writes.
 */
function suppressWsProxyNoise() {
  return {
    name: 'suppress-ws-proxy-noise',
    configureServer() {
      const _write = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk, ...args) => {
        const s = typeof chunk === 'string' ? chunk : chunk.toString();
        // Drop lines that are purely benign disconnect/refused noise.
        if (
          s.includes('ws proxy error') ||
          s.includes('ws proxy socket error') ||
          s.includes('http proxy error') ||
          s.includes('ECONNREFUSED') ||
          (s.includes('EPIPE') && s.includes('socket.io')) ||
          (s.includes('ECONNRESET') && s.includes('socket.io'))
        ) return true;
        return _write(chunk, ...args);
      };
    },
  };
}

const BENIGN = new Set(['EPIPE', 'ECONNRESET', 'ECONNREFUSED']);

export default defineConfig({
  root: '.',
  envDir: process.env.PHURAI_VERCEL_BUILD === 'true' ? './.cloud-env-unused' : '../',
  build: {
    outDir: process.env.PHURAI_VERCEL_BUILD === 'true' ? 'dist' : '../dist',
    emptyOutDir: true,
    cssTarget: 'chrome90',
    rollupOptions: {
      output: {
        // Keep the entry chunk small: long-lived vendor code and the big translation table
        // get their own cacheable files that the browser can load in parallel.
        manualChunks(id) {
          if (id.includes('core/i18n/messages.json')) return 'i18n-messages';
          if (!id.includes('node_modules')) return undefined;
          if (/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) return 'vendor-react';
          if (/node_modules\/(framer-motion|motion|motion-dom|motion-utils)\//.test(id)) return 'vendor-motion';
          if (/node_modules\/(gsap)\//.test(id)) return 'vendor-gsap';
          if (/node_modules\/(socket\.io-client|engine\.io-client|socket\.io-parser)\//.test(id)) return 'vendor-socket';
          return undefined;
        },
      },
    },
  },
  define: {
    'process.env': {}
  },
  plugins: [react(), suppressWsProxyNoise()],

  server: {
    host: '127.0.0.1',
    allowedHosts: ['localhost', '127.0.0.1'],
    port: 5173,
    strictPort: true,
    fs: {
      deny: ['**/local-data/**', '.env', '.env.*', '*.{crt,pem}', '**/.git/**'],
      allow: [
        path.resolve(__dirname, '..')
      ]
    },
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    },
    proxy: {
      '/uploads': {
        target: 'http://127.0.0.1:5001',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:5001',
        changeOrigin: true,
        secure: false,
      },
      '^/menu/.*\\.(png|jpe?g|gif|svg|webp)$': {
        target: 'http://127.0.0.1:5001',
        changeOrigin: true,
        secure: false,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:5001',
        ws: true,
        changeOrigin: true,
        configure: (proxy) => {
          // Suppress benign disconnect errors at the http-proxy level.
          proxy.on('error', (err) => {
            if (!BENIGN.has(err.code)) {
              console.error('[socket.io proxy] error:', err.message);
            }
          });
          proxy.on('proxyReqWs', (_req, _res, socket) => {
            socket.on('error', () => { /* benign disconnect */ });
          });
          proxy.on('open', (proxySocket) => {
            proxySocket.on('error', (err) => {
              if (!BENIGN.has(err.code)) {
                console.error('[socket.io proxy] socket error:', err.message);
              }
            });
          });
        }
      }
    }
  },

  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    },
  },

  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
