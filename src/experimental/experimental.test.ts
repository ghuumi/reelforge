import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { experimental } from '@experimental';
import { build, type Alias } from 'vite';
import { describe, expect, it } from 'vitest';
import config, { androidEdition, buildId, experimentalOnly } from '../../vite.config';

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

describe('the Android edition build contract', () => {
  it('selects storage identity independently from the web feature mode', () => {
    expect(androidEdition({})).toBe('stable');
    expect(androidEdition({ REELFORGE_ANDROID_EDITION: 'stable' })).toBe('stable');
    expect(androidEdition({ REELFORGE_ANDROID_EDITION: 'experimental' })).toBe('experimental');
    expect(() => androidEdition({ REELFORGE_ANDROID_EDITION: 'based' })).toThrow(/stable.*experimental/);

    const previous = process.env.REELFORGE_ANDROID_EDITION;
    process.env.REELFORGE_ANDROID_EDITION = 'experimental';
    const production = config({ command: 'build', mode: 'production' });
    if (previous === undefined) delete process.env.REELFORGE_ANDROID_EDITION;
    else process.env.REELFORGE_ANDROID_EDITION = previous;
    const alias = production.resolve?.alias as readonly Alias[];
    expect(alias[0].replacement.replaceAll('\\', '/')).toMatch(/\/off\.ts$/);
    expect(production.define?.__ANDROID_EDITION__).toBe('"experimental"');
    expect(read('src/lib/platform/nativePaths.ts')).not.toContain('import.meta.env.MODE');
    expect(read('package.json')).toContain('REELFORGE_ANDROID_EDITION=experimental CAPACITOR_BUILD=1 vite build --mode experimental');
  });
});

describe('the Experimental release', () => {
  it('passes only an unsigned one-day artifact from build to the protected signing job', () => {
    const workflow = read('.github/workflows/experimental.yml');
    const build = workflow.slice(workflow.indexOf('\n  apk:'), workflow.indexOf('\n  sign-and-upload:'));
    const protectedJob = workflow.slice(workflow.indexOf('\n  sign-and-upload:'));
    expect(build).toContain('name: ReelForge-Experimental-unsigned');
    expect(build).toContain('retention-days: 1');
    expect(build).not.toContain('${{ secrets.');
    expect(build).not.toContain('id-token: write');
    expect(protectedJob).toMatch(/^ {4}environment: experimental$/m);
    expect(protectedJob).not.toMatch(/actions\/checkout|npm (ci|run|test)|\.\/gradlew|scripts\//);
    expect(workflow).not.toMatch(/gh release|action-gh-release/);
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
