import { beforeEach, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  stateIndex: 0,
  stateValues: [] as unknown[],
  setStatus: vi.fn(),
  setFocus: vi.fn(),
  setLeaving: vi.fn(),
  afterClosing: vi.fn<() => Promise<void>>(),
  closeSheet: vi.fn(),
  flushSave: vi.fn(),
  goHome: vi.fn(),
  pause: vi.fn(),
  useBack: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: () => {
    const setters = [harness.setStatus, harness.setFocus, harness.setLeaving];
    const index = harness.stateIndex++;
    return [harness.stateValues[index], setters[index]];
  },
  useEffect: (effect: () => void | (() => void)) => harness.effects.push(effect),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => 'web' } }));
vi.mock('../../state/editor/runtime', () => ({
  duration: vi.fn(),
  now: vi.fn(),
  pause: harness.pause,
  seek: vi.fn(),
  togglePlay: vi.fn(),
}));
vi.mock('../../state/editor/store', () => {
  const state = {
    deletedProjectId: 'project',
    project: null,
    closeSheet: harness.closeSheet,
  };
  return {
    drainEditorSaveQueue: vi.fn(),
    flushSave: harness.flushSave,
    useEditor: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
    useTime: { setState: vi.fn() },
  };
});
vi.mock('../../lib/navigation/back', () => ({
  afterClosing: harness.afterClosing,
  useBack: harness.useBack,
}));
vi.mock('../../lib/navigation/route', () => ({ goHome: harness.goHome }));
vi.mock('../../lib/db', () => ({ getProjectSnapshot: vi.fn(), projectMediaIds: vi.fn() }));
vi.mock('../../lib/media', () => ({
  ensurePeaks: vi.fn(),
  ensureThumbs: vi.fn(),
  loadAssets: vi.fn(),
}));
vi.mock('./actions', () => ({
  deleteSelected: vi.fn(),
  duplicateSelected: vi.fn(),
  importAndInsert: vi.fn(),
  splitAtPlayhead: vi.fn(),
  takePendingImport: vi.fn(),
}));
vi.mock('../shared/common', () => ({ loadPrefs: vi.fn(() => ({ resolution: '1080p' })) }));
vi.mock('../shared/dialog', () => ({ promptDialog: vi.fn() }));
vi.mock('./editorBack', () => ({ useEditorBack: vi.fn() }));
vi.mock('./Preview', () => ({ Preview: () => null }));
vi.mock('./SheetHost', () => ({ SheetHost: () => null }));
vi.mock('./export/ExportSheet', () => ({
  EXPORT_DEFAULTS: { resolution: '1080p' },
  EXPORT_PREFS_KEY: 'export',
  resolutionLabel: vi.fn(() => '1080p'),
}));
vi.mock('./timeline/Timeline', () => ({ Timeline: () => null }));
vi.mock('./Toolbar', () => ({ Toolbar: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  harness.effects.length = 0;
  harness.stateIndex = 0;
  harness.stateValues = ['ready', true, false];
});

it('cleans up focus mode before navigating away from a deleted project', async () => {
  let finishClosing!: () => void;
  harness.afterClosing.mockImplementation(() => new Promise<void>((resolve) => { finishClosing = resolve; }));
  const { Editor } = await import('./Editor');

  Editor({ id: 'project' });
  expect(harness.useBack).toHaveBeenCalledWith(true, expect.any(Function));

  const deletionEffect = harness.effects[1];
  deletionEffect();
  expect(harness.setLeaving).toHaveBeenCalledWith(true);
  expect(harness.setFocus).toHaveBeenCalledWith(false);
  expect(harness.pause).toHaveBeenCalledOnce();
  expect(harness.closeSheet).toHaveBeenCalledOnce();
  expect(harness.afterClosing).toHaveBeenCalledOnce();
  expect(harness.flushSave).not.toHaveBeenCalled();
  expect(harness.goHome).not.toHaveBeenCalled();

  finishClosing();
  await vi.waitFor(() => expect(harness.goHome).toHaveBeenCalledOnce());
  expect(harness.flushSave).toHaveBeenCalledOnce();
});
