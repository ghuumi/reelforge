import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildLegacySite, ENTRY_PAGES } from './build-legacy-site.mjs';

describe('old-address site', () => {
  it('serves the same self-contained move page at every old entry point, and its CSP allows only those scripts', () => {
    const files = buildLegacySite();
    const page = files['index.html'];
    for (const path of ENTRY_PAGES) expect(files[path]).toBe(page);
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    expect(scripts[0]).toBe('window.REELFORGE_LEGACY_AUTO = false;');
    expect(scripts[1]).toContain('globalThis.reelforgeLegacyExport = exportLegacy');
    expect(scripts[2]).toContain('reelforgeMoveLoaded');
    expect(page).not.toMatch(/<script[^>]*\bsrc=/);
    const csp = page.match(/Content-Security-Policy" content="([^"]+)"/)[1];
    const allowed = csp.match(/script-src ([^;]+)/)[1].split(' ');
    expect(allowed).toEqual(scripts.map((script) => `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`));
    expect(csp).toContain("connect-src 'none'");
  });
});
