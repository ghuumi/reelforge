import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { experimental } from '@experimental';
import { build, type Alias } from 'vite';
import { describe, expect, it } from 'vitest';
import config, { buildId, experimentalOnly, privateFeaturesPath } from '../../vite.config';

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
    await expect(bundle('./privateOff.ts', 'production')).rejects.toThrow(/only the experimental build/);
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

describe('the private downloaders', () => {
  const unix = (path: string) => path.replaceAll('\\', '/');

  it('reach only an experimental build of a checkout that has them', () => {
    expect(unix(privateFeaturesPath('experimental', () => true))).toMatch(/\/src\/experimental\/private\/index\.ts$/);
    expect(unix(privateFeaturesPath('experimental', () => false))).toMatch(/\/src\/experimental\/privateOff\.ts$/);
    expect(unix(privateFeaturesPath('production', () => true))).toMatch(/\/src\/experimental\/privateOff\.ts$/);
    expect(unix(privateFeaturesPath('test', () => true))).toMatch(/\/src\/experimental\/privateOff\.ts$/);
  });

  it('are not in this repository, and Git ignores the folder they are cloned into', () => {
    for (const file of ['youtubeDownload.ts', 'socialDownload.ts']) {
      expect(existsSync(new URL(`./${file}`, import.meta.url))).toBe(false);
    }
    expect(read('.gitignore')).toMatch(/^src\/experimental\/private\/$/m);
  });

  it('are fetched with a read-only key, and tested, before the experimental APK is built', () => {
    const workflow = read('.github/workflows/experimental.yml');
    expect(workflow).toContain('secrets.PRIVATE_OVERLAY_KEY');
    expect(workflow).toContain('git@github.com:ghuumi/reelforge-private.git src/experimental/private');
    expect(workflow).toContain('rm -f "$key"');
    const test = workflow.indexOf('npx vitest run --reporter=default src/experimental/private');
    expect(test).toBeGreaterThan(workflow.indexOf('Fetch the private Experimental code'));
    expect(test).toBeLessThan(workflow.indexOf('npm run build:android:experimental'));
  });

  it('must include an index.ts, or the build stops instead of shipping without downloaders', () => {
    const workflow = read('.github/workflows/experimental.yml');
    const check = workflow.indexOf('[ -f src/experimental/private/index.ts ] ||');
    expect(check).toBeGreaterThan(workflow.indexOf('git clone'));
    expect(check).toBeLessThan(workflow.indexOf('Signing key'));
    expect(workflow.slice(check, workflow.indexOf('\n', check))).toContain('::error::');
  });

  it('record the private commit before its .git folder is removed, and put it in the build and the details', () => {
    const workflow = read('.github/workflows/experimental.yml');
    const record = workflow.indexOf('rev-parse HEAD');
    expect(record).toBeGreaterThan(workflow.indexOf('git clone'));
    expect(record).toBeLessThan(workflow.indexOf('rm -rf src/experimental/private/.git'));
    expect(workflow).toContain('echo "PRIVATE_SHA=$private_sha" >> "$GITHUB_ENV"');
    expect(workflow).toContain('--arg privateCommit "$PRIVATE_SHA"');
    expect(workflow).toMatch(/commit: \$commit, privateCommit: \$privateCommit, builtAt:/);
  });

  it('never print the private code to this public repository log', () => {
    const workflow = read('.github/workflows/experimental.yml');
    // Both commands run only through quietly(), which sends their output to a file and prints a verdict.
    expect(workflow).toMatch(/^ +quietly "The private tests" npx vitest run /m);
    expect(workflow).toMatch(/^ +quietly "The Experimental web build" npm run build:android:experimental$/m);
    expect(workflow).not.toMatch(/^ *(npx vitest|npm run build:android:experimental)/m);
    const quietly = workflow.slice(workflow.indexOf('quietly() {'), workflow.indexOf('# Fails when the folder has no tests'));
    expect(quietly).toContain('> "$log" 2>&1');
    expect(quietly).not.toMatch(/\b(cat|tee|tail|head)\b/);
    // Vitest's GitHub reporter would write failures to the job summary, which is public too.
    expect(quietly).toContain('env -u GITHUB_STEP_SUMMARY');
    expect(workflow).toContain('npx vitest run --reporter=default src/experimental/private');
    // The names of the private files say too much, so they are not listed either.
    expect(workflow).not.toMatch(/\bls\b[^\n]*src\/experimental\/private/);
  });
});

describe('the build id', () => {
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const privateSha = '0123456789abcdef0123456789abcdef01234567';

  it('is the first 12 characters of the public commit, or dev without one', () => {
    expect(buildId({ GITHUB_SHA: sha })).toBe('a1b2c3d4e5f6');
    expect(buildId({})).toBe('dev');
    expect(buildId({ GITHUB_SHA: '' })).toBe('dev');
  });

  it('adds the first 7 characters of the private commit when there is one', () => {
    expect(buildId({ GITHUB_SHA: sha, PRIVATE_SHA: privateSha })).toBe('a1b2c3d4e5f6+0123456');
    expect(buildId({ GITHUB_SHA: sha, PRIVATE_SHA: `${privateSha}\n` })).toBe('a1b2c3d4e5f6+0123456');
  });

  it('ignores a private commit that is empty or not a hash, and has none without a public one', () => {
    expect(buildId({ GITHUB_SHA: sha, PRIVATE_SHA: '' })).toBe('a1b2c3d4e5f6');
    expect(buildId({ GITHUB_SHA: sha, PRIVATE_SHA: 'not a hash' })).toBe('a1b2c3d4e5f6');
    expect(buildId({ PRIVATE_SHA: privateSha })).toBe('dev');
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
