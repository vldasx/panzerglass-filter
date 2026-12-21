import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Extension pages (glass iframe, offscreen engine) and the module service worker.
// The content script is built separately as a classic IIFE (vite.content.config.ts),
// because MV3 content scripts cannot be ES modules.
export default defineConfig(({ mode }) => ({
  root: resolve(import.meta.dirname, 'src'),
  base: '/',
  define: { __DEV__: JSON.stringify(mode !== 'production') },
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome120',
    sourcemap: mode !== 'production',
    minify: mode === 'production',
    modulePreload: false, // the Firefox background loads the engine with import(); no document-based preload helper
    rollupOptions: {
      input: {
        glass: resolve(import.meta.dirname, 'src/glass/glass.html'),
        offscreen: resolve(import.meta.dirname, 'src/offscreen/offscreen.html'),
        welcome: resolve(import.meta.dirname, 'src/welcome/welcome.html'),
        sw: resolve(import.meta.dirname, 'src/background/sw.ts'),
      },
      output: {
        entryFileNames: (chunk) => (chunk.name === 'sw' ? 'background/sw.js' : 'assets/[name]-[hash].js'),
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
}));
