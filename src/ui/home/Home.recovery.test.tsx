import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { syncNativeLibrary } from '../../lib/library/libraryMirror';
import { requestNativeDocumentsPermission } from '../../lib/platform/native';
import { listProjects } from '../../lib/db';
import { drainEditorSaveQueue, toast } from '../../state/editor/store';
import { Home } from './Home';

const harness = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as (() => void)[] }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [harness.slots[index], (value: unknown) => {
      harness.slots[index] = typeof value === 'function' ? value(harness.slots[index]) : value;
    }];
  },
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useEffect: (effect: () => void) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = true;
      harness.effects.push(effect);
    }
  },
}));
vi.mock('../../lib/library/libraryMirror', () => ({
  LIBRARY_SYNC_ERROR_EVENT: 'reelforge:library-sync-error',
  LIBRARY_SYNC_PROGRESS_EVENT: 'reelforge:library-sync-progress',
  syncNativeLibrary: vi.fn(),
}));
vi.mock('../../lib/platform/native', async (original) => ({
  ...await original<typeof import('../../lib/platform/native')>(),
  requestNativeDocumentsPermission: vi.fn(),
}));
vi.mock('../../lib/db', async (original) => ({
  ...await original<typeof import('../../lib/db')>(),
  listProjects: vi.fn(async () => []),
  listFolders: vi.fn(async () => []),
  storageInfo: vi.fn(async () => ({ usage: 0, quota: 0 })),
}));
vi.mock('../../lib/backup/backupReminder', () => ({
  answerReminder: vi.fn(),
  reminderForThisLaunch: vi.fn(async () => false),
  subscribeBackupChanges: vi.fn(() => () => {}),
}));
vi.mock('../../state/editor/store', async (original) => ({
  ...await original<typeof import('../../state/editor/store')>(),
  drainEditorSaveQueue: vi.fn(async () => {}),
  toast: vi.fn(),
}));

interface Props {
  children?: ReactNode;
  onClick?: () => void;
  recoverOnOpen?: boolean;
}
let nodes: ReactElement<Props>[];
function render() {
  harness.cursor = 0;
  nodes = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(Home());
  for (const effect of harness.effects.splice(0)) effect();
}
function button(text: string) {
  return nodes.find((node) => node.type === 'button' && Children.toArray(node.props.children).includes(text));
}

beforeEach(() => {
  harness.slots = [];
  harness.effects = [];
  vi.clearAllMocks();
  vi.stubGlobal('window', new EventTarget());
});
afterEach(() => vi.unstubAllGlobals());

it('waits for queued editor saves before reading the project list', async () => {
  let finish!: () => void;
  vi.mocked(drainEditorSaveQueue).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  vi.mocked(syncNativeLibrary).mockResolvedValueOnce({
    recoveryComplete: true, mirrorPublication: 'unchanged', restored: 0, mirrored: false, records: 0,
  });
  render();
  expect(listProjects).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
});

it('shows a startup warning and persistent guidance for inaccessible recovery files', async () => {
  vi.mocked(syncNativeLibrary).mockResolvedValueOnce({
    recoveryComplete: false, mirrorPublication: 'not-attempted',
    restored: 1, mirrored: false, records: 1, skipped: 1, permissionRequired: true, warning: 'Documents access is denied.',
  });
  render();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Documents access is denied.', 'error'));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('damaged and skipped'), 'error');
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Recovered 1'), 'success');
  render();
  expect(button('Back up and restore')).toBeDefined();
  expect(button('Allow recovery copy')).toBeUndefined();
  expect(nodes.some((node) => node.type === 'p' && Children.toArray(node.props.children).join('').includes('Keep the files'))).toBe(true);
  button('Recover from the folder')!.props.onClick!();
  render();
  expect(nodes.find((node) => node.props.recoverOnOpen !== undefined)?.props.recoverOnOpen).toBe(true);
});

it('shows a warning returned after the permission request', async () => {
  vi.mocked(syncNativeLibrary)
    .mockResolvedValueOnce({
      recoveryComplete: false, mirrorPublication: 'not-attempted',
      restored: 0, mirrored: false, records: 0, permissionRequired: true,
    })
    .mockResolvedValueOnce({
      recoveryComplete: false, mirrorPublication: 'not-attempted',
      restored: 0, mirrored: false, records: 0, permissionRequired: true, warning: 'Documents access is denied.',
    });
  vi.mocked(requestNativeDocumentsPermission).mockResolvedValueOnce(true);
  render();
  await vi.waitFor(() => {
    render();
    expect(button('Allow recovery copy')).toBeDefined();
  });
  button('Allow recovery copy')!.props.onClick!();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Documents access is denied.', 'error'));
  render();
  expect(button('Back up and restore')).toBeDefined();
  expect(button('Allow recovery copy')).toBeUndefined();
});
