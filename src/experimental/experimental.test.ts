import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { experimental } from '@experimental';
import { build, type Alias } from 'vite';
import { describe, expect, it } from 'vitest';
import config, { buildId, experimentalOnly } from '../../vite.config';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(new URL(path, new URL('../../', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** Bundles one file of this section on its own, the way `vite build --mode <mode>` would. */
const bundle = (file: string, mode: string) =>
  build({
    root,
    mode,
    configFile: false,
    logLevel: 'silent',
    plugins: [experimentalOnly()],
    build: { write: false, emptyOutDir: false, rollupOptions: { input: fileURLToPath(new URL(file, import.meta.url)) } },
  });

describe('the Experimental features section', () => {
  it('stops every build but the experimental one that would include it', async () => {
    await expect(bundle('./features.ts', 'production')).rejects.toThrow(/only the experimental build/);
    await expect(bundle('./off.ts', 'production')).resolves.toBeTruthy();
    await expect(bundle('./features.ts', 'experimental')).resolves.toBeTruthy();
  });

  it('gives the public builds the empty stub for @experimental', () => {
    const target = (mode: string) => {
      const alias = config({ command: 'build', mode }).resolve?.alias as readonly Alias[];
      return alias[0].replacement.replaceAll('\\', '/');
    };
    expect(target('production')).toMatch(/\/src\/experimental\/off\.ts$/);
    expect(target('experimental')).toMatch(/\/src\/experimental\/index\.ts$/);
  });

  it('keeps the Newsroom out of every build but the experimental one: its slot is empty, so Home and the route have nothing to open', () => {
    // Vitest resolves @experimental the way a public build does
    expect(experimental.Newsroom).toBeNull();
    // and nothing of it is in a backup either
    expect(experimental.BackupExtras).toEqual([]);
  });
});

describe('the build id', () => {
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

  it('is the first 12 characters of the public commit, or dev without one', () => {
    expect(buildId({ GITHUB_SHA: sha })).toBe('a1b2c3d4e5f6');
    expect(buildId({})).toBe('dev');
    expect(buildId({ GITHUB_SHA: '' })).toBe('dev');
  });

  it('does not depend on a second repository', () => {
    expect(buildId({ GITHUB_SHA: sha })).toBe('a1b2c3d4e5f6');
  });
});

describe('the Experimental release', () => {
  it('is never published from this public repository', () => {
    const workflow = read('.github/workflows/experimental.yml');
    // An artifact or a release here would be public: the APK goes only to private storage.
    expect(workflow).not.toMatch(/upload-artifact|gh release|action-gh-release/);
    // Azure takes uploads only from this environment's jobs; its federated credential names it.
    expect(workflow).toMatch(/^ {4}environment: experimental$/m);
  });

  it('retains each private upload under its app version', () => {
    const workflow = read('.github/workflows/experimental.yml');
    expect(workflow).toContain('version_name="1.$APP_VERSION_CODE-experimental"');
    expect(workflow).toContain('versioned_apk="ReelForge-Experimental-$version_name.apk"');
    expect(workflow).toContain('versioned_details="ReelForge-Experimental-$version_name.json"');
    expect(workflow).toContain('--arg fileName "$versioned_apk"');
    expect(workflow).toContain('upload "$apk" "$versioned_apk"');
    expect(workflow).toContain('upload "$details" "$versioned_details"');
    expect(workflow).toContain('upload "$apk" "$apk"');
    expect(workflow).toContain('upload "$details" "$details"');
    expect(workflow.indexOf('upload "$apk" "$versioned_apk"')).toBeLessThan(
      workflow.indexOf('upload "$details" "$versioned_details"'),
    );
  });
});
