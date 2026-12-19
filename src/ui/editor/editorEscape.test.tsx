import { afterEach, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  cleanups: [] as (() => void)[],
  stateValues: [] as unknown[],
  selectedId: 'clip' as string | null,
  undo: vi.fn(),
  redo: vi.fn(),
  select: vi.fn((id: string | null) => { harness.selectedId = id; }),
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: () => [harness.stateValues.shift(), vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => void | (() => void)) => harness.effects.push(effect),
}));
vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return { ...actual, Capacitor: { ...actual.Capacitor, getPlatform: () => 'android' } };
});
vi.mock('../../state/editor/store', () => {
  const getState = () => ({
    selectedId: harness.selectedId, select: harness.select, undo: harness.undo, redo: harness.redo,
    past: ['edit'], gestureBase: null, deletedProjectId: null, project: {},
  });
  return { useEditor: Object.assign((selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState()), { getState }) };
});
vi.mock('../../lib/navigation/route', () => ({ useRoute: () => ({ name: 'editor', id: 'project' }), goHome: vi.fn() }));
// The keyboard harness never loads a project or renders export controls.
vi.mock('../../lib/media', () => ({}));
vi.mock('../../lib/platform/native', () => ({}));
vi.mock('./actions', () => ({}));
vi.mock('./export/ExportSheet', () => ({}));
vi.mock('../camera/Camera', () => ({ Camera: () => null }));
vi.mock('../cloud/explorer/CloudExplorer', () => ({ CloudExplorer: () => null }));
vi.mock('../home/Home', () => ({ Home: () => null }));
vi.mock('../Studio', () => ({ Studio: () => null }));
vi.mock('./Preview', () => ({ Preview: () => null }));
vi.mock('./timeline/Timeline', () => ({ Timeline: () => null }));
vi.mock('./Toolbar', () => ({ Toolbar: () => null }));
vi.mock('./SheetHost', () => ({ SheetHost: () => null }));
vi.mock('../shared/dialog', () => ({ DialogHost: () => null, promptDialog: vi.fn() }));

afterEach(() => {
  for (const cleanup of harness.cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountEditor() {
  vi.resetModules();
  vi.clearAllMocks();
  harness.stateValues = ['ready', false, false];
  harness.selectedId = 'clip';
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('Element', class { closest() { return null; } });
  vi.stubGlobal('HTMLElement', class {});
  const historyBack = vi.fn();
  vi.stubGlobal('history', { pushState: vi.fn(), back: historyBack });
  const { Editor } = await import('./Editor');
  const { App } = await import('../../App');
  const { pushBack } = await import('../../lib/navigation/back');
  const { openOverlay } = await import('../../lib/navigation/overlay');

  Editor({ id: 'project' });
  harness.effects.shift(); // Skip project loading; exercise the mounted editor's handlers.
  for (const effect of harness.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) harness.cleanups.push(cleanup);
  }
  App();
  for (const effect of harness.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) harness.cleanups.push(cleanup);
  }
  return { historyBack, pushBack, openOverlay };
}

it('allows history shortcuts on compact sheet buttons but leaves plain keys and editable fields alone', async () => {
  const { openOverlay } = await mountEditor();
  const control = new Element();
  const field = new Element();
  vi.spyOn(field, 'closest').mockReturnValue(field);
  const element = { contains: (target: Element) => target === control || target === field } as HTMLElement;
  const release = openOverlay({ kind: 'sheet', modal: false, element, onClose: vi.fn() });
  const keydown = (key: string, target: Element, modifiers: KeyboardEventInit = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...modifiers });
    Object.defineProperty(event, 'target', { value: target });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(keydown(' ', control)).toBe(false);
  expect(keydown('ArrowLeft', control)).toBe(false);
  expect(keydown('z', field, { ctrlKey: true })).toBe(false);
  expect(keydown('z', control, { ctrlKey: true })).toBe(true);
  expect(keydown('Z', control, { metaKey: true, shiftKey: true })).toBe(true);
  expect(keydown('y', control, { ctrlKey: true })).toBe(true);
  expect(keydown('z', new Element(), { metaKey: true })).toBe(true);
  expect(harness.undo).toHaveBeenCalledTimes(2);
  expect(harness.redo).toHaveBeenCalledTimes(2);
  release();
});

it('clears selection on Escape with the Android guard, but closes a surface first', async () => {
  const { historyBack, pushBack, openOverlay } = await mountEditor();
  const escape = () => {
    const event = new Event('keydown', { cancelable: true });
    Object.defineProperty(event, 'key', { value: 'Escape' });
    window.dispatchEvent(event);
    return event;
  };
  const closeSurface = vi.fn();
  pushBack(closeSurface);
  const cancel = vi.fn();
  openOverlay({ kind: 'confirm', modal: true, onClose: cancel });
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'z', ctrlKey: true }));
  expect(harness.undo).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('popstate'));
  expect(cancel).toHaveBeenCalledOnce();
  expect(closeSurface).not.toHaveBeenCalled();

  expect(escape().defaultPrevented).toBe(true);
  expect(closeSurface).toHaveBeenCalledOnce();
  expect(historyBack).toHaveBeenCalledOnce();
  expect(harness.select).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('popstate'));
  expect(closeSurface).toHaveBeenCalledOnce();

  expect(escape().defaultPrevented).toBe(true);
  expect(harness.select).toHaveBeenCalledExactlyOnceWith(null);
  expect(historyBack).toHaveBeenCalledOnce();
  expect(harness.undo).not.toHaveBeenCalled();
});
