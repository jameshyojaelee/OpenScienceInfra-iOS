import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const devHost = process.env.TAURI_DEV_HOST;

/**
 * Vite's `base: "./"` rewrites `/manifest.webmanifest` and `/icons/apple-touch-icon.png`
 * to `./...`. Keep root-level PWA metadata links root-absolute so Chrome on iOS
 * (`SFAddToHomeScreenInfo`) and Safari always resolve the manifest & touch icon cleanly.
 */
function preserveRootPwaHeadLinks(): Plugin {
  return {
    name: 'preserve-root-pwa-head-links',
    transformIndexHtml(html) {
      return html
        .replace('href="./manifest.webmanifest"', 'href="/manifest.webmanifest"')
        .replace('href="./favicon.svg"', 'href="/favicon.svg"')
        .replace('href="./icons/apple-touch-icon.png"', 'href="/icons/apple-touch-icon.png"')
        .replace('src="./osi-pwa-shim.js"', 'src="/osi-pwa-shim.js"');
    },
  };
}

// `base: "./"` keeps every asset URL relative so the Hub loads from the
// Tauri asset protocol and studios can live at `./studios/<slug>/index.html`.
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), preserveRootPwaHeadLinks()],
  clearScreen: false,
  server: {
    // Must match `build.devUrl` in src-tauri/tauri.conf.json.
    port: 5180,
    strictPort: true,
    host: devHost || false,
    hmr: devHost ? { protocol: 'ws', host: devHost, port: 5183 } : undefined,
  },
  build: {
    target: 'safari16',
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
  },
});
