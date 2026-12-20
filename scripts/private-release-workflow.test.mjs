import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n');
const workflow = read('.github/workflows/trigger-private-release.yml');
const docs = read('docs/BUILD_AND_OPERATIONS.md');
const section = (yaml, key) => yaml.match(new RegExp(`^${key}:[^\\S\\n]*\\n((?:[^\\S\\n]+.*\\n|\\n)+)`, 'm'))?.[1] ?? '';

describe('private release dispatch workflow', () => {
  it('runs only once per non-deleted push to main', () => {
    expect(section(workflow, 'on').trim()).toBe('push:\n    branches: [main]');
    expect(workflow).toContain('if: github.event.deleted == false');
    expect(workflow).not.toMatch(/\bpull_request:|\bworkflow_dispatch:|\bschedule:/);
    expect(workflow.match(/^\s+gh api \\/gm)).toHaveLength(1);
  });

  it('sends the exact pushed commit as the private receiver ref', () => {
    expect(workflow).toContain('REELFORGE_REF: ${{ github.sha }}');
    expect(workflow).toContain('"/repos/ghuumi/reelforge-private/dispatches"');
    expect(workflow).toContain('-f event_type=reelforge-main');
    expect(workflow).toContain('-f "client_payload[reelforge_ref]=$REELFORGE_REF"');
  });

  it('uses only the target-scoped dispatch credential and documents its scope', () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m);
    expect(workflow).toContain('GH_TOKEN: ${{ secrets.REELFORGE_PRIVATE_DISPATCH_TOKEN }}');
    expect(workflow).not.toContain('${{ github.token }}');
    expect(docs).toContain('`REELFORGE_PRIVATE_DISPATCH_TOKEN`');
    expect(docs).toContain('`ghuumi/reelforge-private`');
    expect(docs).toContain('`Contents: Read and write`');
  });
});
