import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { writeBackup } from '../../lib/backup/backup';
import { recoverFromNativeFolder } from '../../lib/library/folderRecovery';
import { isNativeApp } from '../../lib/shared/util';
import { flushSaveChecked } from '../../state/editor/store';
import { BackupSheet } from './BackupSheet';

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
  useRef: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = { current: initial };
    return harness.slots[index];
  },
  useEffect: (effect: () => void) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = true;
      harness.effects.push(effect);
    }
  },
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('../../lib/backup/backup', async (original) => ({
  ...await original<typeof import('../../lib/backup/backup')>(),
  estimateBackup: vi.fn(async () => ({ projects: 1, media: 0, clips: 0, extras: [], bytes: 0, missing: 0 })),
  writeBackup: vi.fn(),
}));
vi.mock('../../lib/backup/backupActivity', () => ({ claimBackupActivityCoordinated: vi.fn(async () => () => {}) }));
vi.mock('../../lib/platform/device', async (original) => ({
  ...await original<typeof import('../../lib/platform/device')>(),
  holdWakeLock: () => () => {},
}));
vi.mock('../../lib/shared/util', async (original) => ({
  ...await original<typeof import('../../lib/shared/util')>(),
  downloadBlob: vi.fn(),
  isNativeApp: vi.fn(() => false),
}));
vi.mock('../../lib/platform/native', async (original) => ({
  ...await original<typeof import('../../lib/platform/native')>(),
  nativeOtherInstalls: vi.fn(async () => []),
}));
vi.mock('../../lib/library/folderRecovery', () => ({ recoverFromNativeFolder: vi.fn() }));
vi.mock('../../state/editor/store', async (original) => ({
  ...await original<typeof import('../../state/editor/store')>(),
  flushSaveChecked: vi.fn(),
  toast: vi.fn(),
}));

interface Props {
  children?: ReactNode;
  onClick?: () => void;
}

function render(props: Partial<Parameters<typeof BackupSheet>[0]> = {}) {
  harness.cursor = 0;
  const nodes: ReactElement<Props>[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(BackupSheet({ onClose: vi.fn(), onRestored: vi.fn(), onBackedUp: vi.fn(), ...props }));
  for (const effect of harness.effects.splice(0)) effect();
  return nodes;
}

function startBackup() {
  const button = render().find((node) =>
    node.type === 'button' && Children.toArray(node.props.children).includes('Download a backup'));
  expect(button).toBeDefined();
  button!.props.onClick!();
}

beforeEach(() => {
  harness.slots = [];
  harness.effects = [];
  vi.clearAllMocks();
  vi.mocked(isNativeApp).mockReturnValue(false);
  vi.mocked(writeBackup).mockResolvedValue({
    projects: 1, folders: 0, media: 0, clips: 0, extras: [], missing: 0, bytes: 0, files: true,
  });
});

it('waits for editor saves before creating a manual archive', async () => {
  let finish!: () => void;
  vi.mocked(flushSaveChecked).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  startBackup();
  await vi.waitFor(() => expect(flushSaveChecked).toHaveBeenCalledOnce());
  expect(writeBackup).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(writeBackup).toHaveBeenCalledOnce());
});

it('does not create an archive if an editor save failed', async () => {
  vi.mocked(flushSaveChecked).mockRejectedValueOnce(new Error('save failed'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  startBackup();
  await vi.waitFor(() => expect(error).toHaveBeenCalled());
  expect(writeBackup).not.toHaveBeenCalled();
  error.mockRestore();
});

it('recovers from the chosen folder when opened for recovery on Android', async () => {
  vi.mocked(isNativeApp).mockReturnValue(true);
  vi.mocked(recoverFromNativeFolder).mockResolvedValueOnce({
    sources: 2, projects: 3, media: 4, clips: 0, folders: 1, alreadyHere: 0, unavailable: 0, damaged: 0, backupFiles: [],
  });
  const onRestored = vi.fn();
  render({ recoverOnOpen: true, onRestored });
  await vi.waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
  const rows = render().find((node) => 'rows' in node.props)?.props as { rows?: unknown } | undefined;
  expect(rows?.rows).toEqual([['Projects brought back', 3], ['Videos, photos and audio', 4], ['Folders', 1]]);
});
