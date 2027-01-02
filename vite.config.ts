import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// The Android app (Capacitor) serves the build from the root; GitHub Pages serves it from /reelforge/.
const BASE = process.env.CAPACITOR_BUILD ? '/' : '/reelforge/';

/**
 * Which commit a build is made from. The app compares it with the one it last ran as, to notice an update. The
 * local development is identified as `dev`.
 */
export function buildId(env: { GITHUB_SHA?: string } = process.env): string {
  const commit = (env.GITHUB_SHA ?? '').slice(0, 12);
  return commit || 'dev';
}

export type AndroidEdition = 'stable' | 'experimental';

/** Selects the Android package-owned storage identity without changing feature availability. */
export function androidEdition(env: { REELFORGE_ANDROID_EDITION?: string } = process.env): AndroidEdition {
  const edition = env.REELFORGE_ANDROID_EDITION || 'stable';
  if (edition !== 'stable' && edition !== 'experimental') {
    throw new Error(`REELFORGE_ANDROID_EDITION must be "stable" or "experimental", not "${edition}".`);
  }
  return edition;
}

// The Experimental features section (src/experimental) goes only into Reelly? Experimental, built with
// `--mode experimental`. Every other build, the public website and APK included, gets src/experimental/off.ts for
// `@experimental`, and experimentalOnly() stops it if any other file from that folder would still end up in it.
export const EXPERIMENTAL_MODE = 'experimental';

/**
 * Prevents unreleased code from entering an ordinary production bundle.
 *
 * The plugin runs only for non-experimental builds. It allows the stable `off.ts`
 * adapter, but errors during Vite's load phase for every other module below
 * `src/experimental/`, failing the build before an accidental transitive import
 * can be shipped.
 */
export function experimentalOnly(): Plugin {
  let section = '';
  return {
    name: 'rf-experimental-only',
    apply: (_, { command, mode }) => command === 'build' && mode !== EXPERIMENTAL_MODE,
    /** Captures Vite's normalized project root before modules are loaded. */
    configResolved(config) {
      section = `${normalizePath(config.root)}/src/experimental/`;
    },
    /**
     * Inspects every resolved experimental-path import and rejects unstable
     * modules in stable builds while allowing the contract-compatible adapter.
     */
    load(id) {
      const file = normalizePath(id.split('?')[0]);
      if (file.startsWith(section) && file !== `${section}off.ts`) {
        this.error(
          `src/experimental/${file.slice(section.length)} is experimental, so only the experimental build (--mode experimental) may include it. The rest of the app reaches that section only through '@experimental'.`,
        );
      }
      return null;
    },
  };
}

// The license and its third-party notices live once, at the repository root, and ship with every build:
// the website serves them next to index.html and the Android app carries them in its assets.
const LEGAL_FILES = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];

/**
 * Copies repository-root legal notices into every distribution.
 *
 * Emitting the files through Rollup keeps one source of truth and ensures the
 * PWA, native assets copied by Capacitor and the website all receive identical
 * license text.
 */
function legalFiles(): Plugin {
  return {
    name: 'rf-legal-files',
    /** Emits root legal documents as literal bundle assets. */
    generateBundle() {
      for (const fileName of LEGAL_FILES) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(new URL(`./${fileName}`, import.meta.url), 'utf8') });
      }
    },
  };
}

/** The old GitHub Pages origin cannot serve new code; this standalone file runs there from DevTools. */
function legacyExport(): Plugin {
  return {
    name: 'rf-legacy-export',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'reelforge-legacy-export.js',
        source: readFileSync(new URL('./src/lib/legacy/legacyExport.js', import.meta.url), 'utf8'),
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: BASE,
  define: {
    __BUILD_ID__: JSON.stringify(buildId()),
    __ANDROID_EDITION__: JSON.stringify(androidEdition()),
  },
  resolve: {
    alias: [
      {
        find: /^@experimental$/,
        replacement: fileURLToPath(new URL(`./src/experimental/${mode === EXPERIMENTAL_MODE ? 'index' : 'off'}.ts`, import.meta.url)),
      },
    ],
  },
  plugins: [
    react(),
    legalFiles(),
    legacyExport(),
    experimentalOnly(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: null,
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        id: BASE,
        name: 'Reelly? – Video Editor',
        short_name: 'Reelly?',
        description:
          'Edit videos on your phone: trim, split, auto-captions, text, music, voiceover, transitions, filters, background removal and HD export.',
        lang: 'en',
        theme_color: '#0b0b0f',
        background_color: '#0b0b0f',
        display: 'standalone',
        orientation: 'portrait',
        start_url: BASE,
        scope: BASE,
        categories: ['photo', 'video', 'productivity'],
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Icons are added by includeAssets and the manifest, so they aren't globbed again here.
        globPatterns: ['**/*.{js,css,html}', 'assets/*-latin-[0-9]*-*.woff2'],
        // The on-device AI runtimes are large and optional: cache them when captions or cutouts are used.
        globIgnores: ['**/captions.worker*', '**/background.worker*', '**/*.wasm'],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        // The legal files are plain files next to index.html, not app screens, so they open as themselves.
        navigateFallbackDenylist: [/\/(LICENSE|THIRD_PARTY_NOTICES\.md)(\?.*)?$/],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.endsWith('.woff2') || url.pathname.endsWith('.woff'),
            handler: 'CacheFirst',
            options: { cacheName: 'rf-fonts', expiration: { maxEntries: 300 } },
          },
          {
            urlPattern: ({ url }) => url.pathname.includes('/assets/captions.worker'),
            handler: 'CacheFirst',
            options: { cacheName: 'rf-captions', expiration: { maxEntries: 8 } },
          },
          {
            urlPattern: ({ url }) => url.pathname.includes('/assets/background.worker'),
            handler: 'CacheFirst',
            options: { cacheName: 'rf-background', expiration: { maxEntries: 8 } },
          },
          {
            urlPattern: ({ url }) => url.origin === self.location.origin && /\/assets\/(?:face_landmarker-.*\.task|vision_wasm_.*\.wasm)$/.test(url.pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'rf-magic-mirror', expiration: { maxEntries: 6 } },
          },
        ],
      },
    }),
  ],
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 6000,
  },
}));
