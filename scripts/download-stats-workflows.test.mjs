import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bankMarker, LEDGER_BRANCH, LEDGER_FILE, readBanked, REPORT_LABEL } from './download-stats.mjs';

const root = new URL('../', import.meta.url);
// Windows checkouts turn line endings into CRLF; the patterns below are written for LF.
const read = (path) => readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n');

/** The indented lines under a top-level key such as `on:` or `permissions:`. */
const section = (yaml, key) => yaml.match(new RegExp(`^${key}:[^\\S\\n]*\\n((?:[^\\S\\n]+.*\\n|\\n)+)`, 'm'))?.[1] ?? '';

const publishStep = (yaml) => yaml.match(/^ {6}- name: Publish the "Latest Android app" release\n[\s\S]*?(?=^ {6}- |^ {2}\S|(?![\s\S]))/m)?.[0] ?? '';

const expectPublishMetadata = (yaml) => {
  const publish = publishStep(yaml);
  expect(publish).toContain('--arg packageName "io.github.monicariverawork.reelforge"');
  expect(publish).toContain('--arg fileName "ReelForge.apk"');
  expect(publish).toContain('--arg certSha256 "$CERT_SHA256"');
  expect(publish).toContain('certSha256: $certSha256');
  expect(publish).toContain('> ReelForge.json');
  expect(publish).toContain('gh release create android-latest ReelForge.apk ReelForge.json');
};

// These are the places where the workflows and scripts/download-stats.mjs have to agree. Each one fails
// quietly in CI (a dropped count, a missing weekly issue), so they are checked here instead.
describe('download count carried across releases', () => {
  const workflow = read('.github/workflows/android.yml');
  const publish = publishStep(workflow);

  it('reads the old release count marker and puts it in the new notes without running repository code', () => {
    expect(publish).toContain(`jq -r '.body // ""'`);
    expect(publish).toContain('.download_count // 0');
    expect(publish).toContain('banked + live');
    expect(publish).not.toContain('node scripts/download-stats.mjs bank');
    expect(publish).toContain('--notes-file "$RUNNER_TEMP/release-notes.md"');
    expect(publish.indexOf(`jq -r '.body // ""'`)).toBeLessThan(publish.indexOf('gh release delete'));
  });

  it('lets a run on main finish instead of cancelling it half way through the swap', () => {
    expect(section(workflow, 'concurrency')).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}");
  });

  it('accepts the marker the script writes and nothing else', () => {
    const pattern = publish.match(/grep -Eqx '([^']+)'/)?.[1];
    expect(pattern).toBeTruthy();
    const accepts = (text) => new RegExp(`^${pattern}$`).test(text);
    expect(accepts(bankMarker(0))).toBe(true);
    expect(accepts(bankMarker(48213))).toBe(true);
    expect(accepts('')).toBe(false);
    expect(accepts('<!-- rf-banked-downloads:many -->')).toBe(false);
    expect(readBanked(bankMarker(48213))).toBe(48213);
  });
});

// The version code is the run number plus an offset; run numbers restart if a workflow is renamed, and Android refuses a lower code.
describe('APK version code and checksum', () => {
  const workflow = read('.github/workflows/android.yml');
  const publish = publishStep(workflow);
  const experimental = read('.github/workflows/experimental.yml');

  it('refuses to replace a newer Stable release before deleting it', () => {
    const guard = publish.indexOf('"$APP_VERSION_CODE" -lt "$previous"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(publish.indexOf('gh release delete'));
    // Must match the title the release is created with.
    expect(publish).toContain('s/.*(build \\([0-9][0-9]*\\)).*/\\1/p');
    expect(publish).toContain('--title "Latest Android app (build $APP_VERSION_CODE)"');
  });

  it('stops publishing when the current release cannot be read, unless it does not exist', () => {
    const readFailure = publish.match(/elif ! grep -q '([^']+)' "\$RUNNER_TEMP\/previous-release\.err"; then\n([\s\S]*?)\n\s*fi\n/);
    expect(readFailure?.[1]).toBe('HTTP 404');
    expect(readFailure?.[2]).toContain('exit 1');
    expect(publish.indexOf(readFailure[0])).toBeLessThan(publish.indexOf('gh release delete'));
  });

  it('stops publishing when the current release title has no build number', () => {
    const unreadable = publish.match(/if ! \[\[ "\$previous" =~ \^\[0-9\]\+\$ \]\]; then\n([\s\S]*?)\n\s*fi\n/);
    expect(unreadable?.[1]).toContain("Couldn't read the build number");
    expect(unreadable?.[1]).toContain('exit 1');
    expect(publish.indexOf(unreadable[0])).toBeLessThan(publish.indexOf('gh release delete'));
  });

  it('uses the offset version code everywhere instead of the raw run number', () => {
    for (const yaml of [workflow, experimental]) {
      expect(section(yaml, 'env')).toMatch(/^\s+VERSION_CODE_OFFSET: \d+$/m);
      expect(yaml).toContain('$((GITHUB_RUN_NUMBER + VERSION_CODE_OFFSET))');
    }
    const apkJob = workflow.slice(workflow.indexOf('\n  apk:\n'));
    expect(apkJob).not.toContain('github.run_number');
    expect(apkJob).toContain('VERSION_CODE: ${{ env.APP_VERSION_CODE }}');
    expect(apkJob).toContain('VERSION_CODE: ${{ needs.sign.outputs.version_code }}');
    expect(experimental).not.toContain('github.run_number');
    expect(experimental).toContain('--argjson versionCode "$APP_VERSION_CODE"');
  });

  it('publishes the APK and certificate fingerprints in the Stable release notes', () => {
    const notes = publish.slice(0, publish.indexOf('release-notes.md"\n'));
    expect(notes).toContain('APK SHA-256');
    expect(notes).toContain('Signing certificate SHA-256');
  });

  it('publishes signed release metadata for the in-app Android update feed', () => {
    expectPublishMetadata(workflow);
  });

  it('rejects missing release metadata certificate even when storage still supplies it', () => {
    const arg = '--arg certSha256 "$CERT_SHA256"';
    const broken = workflow.replace(arg, '');
    expect(publishStep(broken)).not.toContain(arg);
    expect(broken.slice(broken.indexOf('\n  storage:\n'))).toContain(arg);
    expect(() => expectPublishMetadata(broken)).toThrow();
    const withoutField = workflow.replace('certSha256: $certSha256, ', '');
    expect(publishStep(withoutField)).toContain(arg);
    expect(() => expectPublishMetadata(withoutField)).toThrow();
  });

  it('rechecks the published Stable release before uploading to storage', () => {
    const storage = workflow.slice(workflow.indexOf('\n  storage:\n'));
    const read = storage.indexOf('gh api "repos/$GITHUB_REPOSITORY/releases/tags/android-latest"');
    const guard = storage.indexOf('"$VERSION_CODE" -lt "$published"');
    expect(storage).toContain('GH_TOKEN: ${{ github.token }}');
    expect(read).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(read);
    expect(guard).toBeLessThan(storage.indexOf('az storage blob upload'));
    expect(storage).toContain('s/.*(build \\([0-9][0-9]*\\)).*/\\1/p');
  });

  it('refuses to replace a newer Experimental upload before uploading', () => {
    const guard = experimental.indexOf('"$APP_VERSION_CODE" -lt "$previous"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(experimental.indexOf('upload "$apk" "$versioned_apk"'));
  });
});

describe('daily download count workflow', () => {
  const workflow = read('.github/workflows/download-stats.yml');

  it('runs once a day, or when started by hand, and never on a push', () => {
    const triggers = section(workflow, 'on');
    expect(triggers).toMatch(/schedule:\s*\n\s*- cron: '\d{1,2} \d{1,2} \* \* \*'/);
    expect(triggers).toContain('workflow_dispatch:');
    expect(triggers).not.toMatch(/\bpush\b|\bpull_request/);
  });

  it('may save its numbers and open issues, and nothing else', () => {
    const granted = section(workflow, 'permissions').split('\n').map((line) => line.trim()).filter(Boolean);
    expect(granted.sort()).toEqual(['contents: write', 'issues: write']);
  });

  it('keeps one count running at a time', () => {
    expect(section(workflow, 'concurrency')).toContain('cancel-in-progress: false');
  });

  it('saves the numbers where the script and the docs expect them', () => {
    expect(workflow).toContain(`git ls-remote --exit-code --heads origin ${LEDGER_BRANCH}`);
    expect(workflow).toContain(`switch --orphan ${LEDGER_BRANCH}`);
    expect(workflow).toContain(`git push origin HEAD:${LEDGER_BRANCH}`);
    expect(workflow).toContain(`--ledger "$RUNNER_TEMP/stats/${LEDGER_FILE}"`);
  });

  it('files each weekly report under the one label it looks for', () => {
    const uses = workflow.match(new RegExp(`--label ${REPORT_LABEL}(?![\\w-])`, 'g')) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
    expect(workflow).not.toMatch(new RegExp(`--label (?!${REPORT_LABEL}(?![\\w-]))`));
  });
});

describe('npm run downloads', () => {
  it('prints the live report from the same script', () => {
    expect(JSON.parse(read('package.json')).scripts.downloads).toBe('node scripts/download-stats.mjs report');
  });
});
