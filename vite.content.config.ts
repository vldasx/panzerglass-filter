import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ mode }) => ({
  define: { __DEV__: JSON.stringify(mode !== 'production') },
  build: {
    outDir: resolve(import.meta.dirname, 'dist/content'),
    emptyOutDir: false,
    target: 'chrome120',
    minify: mode === 'production',
    lib: {
      entry: resolve(import.meta.dirname, 'src/content/content.ts'),
      formats: ['iife'],
      name: 'PanzerglassFilter',
      fileName: () => 'content.js',
    },
  },
}));
