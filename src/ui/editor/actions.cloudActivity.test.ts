import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaAsset } from '../../types';
import { readCloudActivity } from '../../lib/cloud/transfers/cloudActivity';
import { saveProject } from '../../lib/db';
import { newProject } from '../../lib/editor/defaults';
import { importFiles } from '../../lib/media';
import { afterClosing } from '../../lib/navigation/back';
import { openProject } from '../../lib/navigation/route';
import { useEditor } from '../../state/editor/store';
import { importAndInsert, startProject, takePendingImport } from './actions';

vi.mock('../../lib/db', () => ({
  listProjects: vi.fn(async () => []),
  saveProject: vi.fn(async () => {}),
  requestPersistence: vi.fn(),
}));
vi.mock('../../lib/media', () => ({ importFiles: vi.fn() }));
vi.mock('../../lib/platform/device', () => ({ acquireWakeLock: vi.fn(), primeKeyboard: vi.fn() }));
vi.mock('../../lib/platform/haptics', () => ({ haptic: vi.fn() }));
vi.mock('../../lib/navigation/back', () => ({ afterClosing: vi.fn(async () => {}) }));
vi.mock('../../lib/navigation/route', () => ({ openProject: vi.fn() }));
vi.mock('../shared/dialog', () => ({ promptDialog: vi.fn() }));
vi.mock('../library/folders', () => ({ chooseLibraryFolder: vi.fn(async () => ({ folderId: null })) }));

const files = ['bad.mp4', 'good.png'].map((name) => new File(['media'], name));
const keys = ['bad-cloud-key', 'good-cloud-key'];
const asset: MediaAsset = {
  id: 'good', name: 'good.png', kind: 'image', mime: 'image/png', size: 5,
  width: 100, height: 100, duration: 0, hasAudio: false, createdAt: 1,
  canDecodeVideo: false, canDecodeAudio: false,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(afterClosing).mockResolvedValue();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  });
  useEditor.getState().open(newProject('Cloud project'));
  vi.mocked(importFiles).mockReset();
  vi.mocked(importFiles).mockResolvedValue({ assets: [asset], sources: [1], errors: ['bad.mp4: corrupt or storage full'] });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('hands cloud identities through project creation without prematurely marking files', async () => {
  expect(await startProject(files, { cloudActivityKeys: keys, speeds: [1, 2] })).toBe(true);
  const project = vi.mocked(saveProject).mock.calls[0][0];
  const pending = takePendingImport(project.id);
  expect(pending).toMatchObject({ files, cloudActivityKeys: keys, speeds: [1, 2] });
  expect(readCloudActivity(keys[0])).toEqual({});
  expect(readCloudActivity(keys[1])).toEqual({});

  useEditor.getState().open(project);
  await importAndInsert(pending!.files, 'main', pending!);
  expect(useEditor.getState().project?.main).toMatchObject([{ mediaId: asset.id }]);
  expect(readCloudActivity(keys[0])).toEqual({});
  expect(readCloudActivity(keys[1])).toEqual({ readState: 'read', projectCreatedAt: expect.any(Number) });
  expect(takePendingImport(project.id)).toBeNull();
});

it('waits for the folder chooser to leave history before opening the project', async () => {
  let finishClosing!: () => void;
  let chooserClosed!: () => void;
  const chooserClosing = new Promise<void>((resolve) => { finishClosing = resolve; });
  const reachedClosing = new Promise<void>((resolve) => { chooserClosed = resolve; });
  vi.mocked(afterClosing).mockImplementationOnce(() => {
    chooserClosed();
    return chooserClosing;
  });

  const creating = startProject(files);
  await reachedClosing;
  expect(saveProject).toHaveBeenCalledOnce();
  expect(openProject).not.toHaveBeenCalled();

  finishClosing();
  expect(await creating).toBe(true);
  expect(openProject).toHaveBeenCalledOnce();
});

it('records nothing while import is pending or when insertion fails', async () => {
  let finish!: (value: Awaited<ReturnType<typeof importFiles>>) => void;
  vi.mocked(importFiles).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const insertion = importAndInsert(files, 'main', { cloudActivityKeys: keys });
  expect(readCloudActivity(keys[1])).toEqual({});
  vi.spyOn(useEditor.getState(), 'apply').mockImplementationOnce(() => { throw new Error('Insertion failed'); });
  finish({ assets: [asset], sources: [1], errors: [] });
  await expect(insertion).rejects.toThrow('Insertion failed');
  expect(readCloudActivity(keys[1])).toEqual({});
});

it('does not mark or insert into a different project after a pending import completes', async () => {
  vi.mocked(importFiles).mockImplementationOnce(async () => {
    useEditor.getState().open(newProject('Another project'));
    return { assets: [asset], sources: [1], errors: [] };
  });
  await importAndInsert(files, 'main', { cloudActivityKeys: keys });
  expect(useEditor.getState().project?.main).toEqual([]);
  expect(readCloudActivity(keys[1])).toEqual({});
});

it('reports history storage failures without losing inserted media', async () => {
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Full'); });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await importAndInsert(files, 'main', { cloudActivityKeys: keys });
  expect(useEditor.getState().project?.main).toMatchObject([{ mediaId: asset.id }]);
  expect(log).toHaveBeenCalledWith('Could not save local cloud activity', expect.any(Error));
  expect(useEditor.getState().toasts).toContainEqual(expect.objectContaining({
    kind: 'error', text: 'The action succeeded, but its history could not be saved on this device.',
  }));
});
