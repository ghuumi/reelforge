import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('location', { hash: '', replace: vi.fn() });
  const browser = {
    state: null as unknown,
    back: vi.fn(),
    replaceState: vi.fn((state: unknown) => { browser.state = state; }),
  };
  vi.stubGlobal('history', browser);
});

afterEach(() => {
  window.dispatchEvent(new Event('hashchange'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const load = () => import('./route');

it('reads every screen from the hash and falls back to Home', async () => {
  const { parseRoute } = await load();
  expect(parseRoute('')).toEqual({ name: 'home' });
  expect(parseRoute('#/')).toEqual({ name: 'home' });
  expect(parseRoute('#/studio')).toEqual({ name: 'studio' });
  expect(parseRoute('#/camera')).toEqual({ name: 'camera' });
  expect(parseRoute('#/cloud')).toEqual({ name: 'cloud' });
  expect(parseRoute('#/newsroom')).toEqual({ name: 'newsroom' });
  expect(parseRoute('#/p/p_abc-123')).toEqual({ name: 'editor', id: 'p_abc-123' });
  // Near misses are not screens.
  expect(parseRoute('#/cameras')).toEqual({ name: 'home' });
  expect(parseRoute('#/cloudy')).toEqual({ name: 'home' });
  expect(parseRoute('#/newsrooms')).toEqual({ name: 'home' });
  expect(parseRoute('#/p/')).toEqual({ name: 'home' });
});

it('pushes the camera, the cloud files and the Newsroom on top of Home', async () => {
  const { openCamera, openCloud, openNewsroom } = await load();
  openCamera();
  expect(location.hash).toBe('#/camera');
  openCloud();
  expect(location.hash).toBe('#/cloud');
  expect(history.state.reelforgeCloudCanGoBack).toBe(true);
  openNewsroom();
  expect(location.hash).toBe('#/newsroom');
});

it('hands a recording to an already open studio without replacing its route', async () => {
  const { openStudio, openStudioSource, takeStudioSource } = await load();
  openStudio();
  window.dispatchEvent(new Event('hashchange'));
  const file = new File(['recording'], 'recording.webm', { type: 'video/webm' });
  const received = vi.fn();
  window.addEventListener('reelforgeStudioSource', received);
  openStudioSource(file, 'screen');
  expect(received).toHaveBeenCalledOnce();
  expect(takeStudioSource()).toEqual({ file, from: 'screen' });
  expect(takeStudioSource()).toBeNull();
  expect(location.replace).not.toHaveBeenCalled();
});

it('pushes a recording over Home so Back returns to Home', async () => {
  const { goHome, openStudioSource, takeStudioSource } = await load();
  const file = new File(['recording'], 'recording.webm', { type: 'video/webm' });
  openStudioSource(file, 'screen');
  expect(location.hash).toBe('#/studio');
  expect(location.replace).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(takeStudioSource()).toEqual({ file, from: 'screen' });
});

it('replaces an intermediate route with a recording in studio', async () => {
  const { openCloud, openStudioSource } = await load();
  openCloud();
  window.dispatchEvent(new Event('hashchange'));
  openStudioSource(new File(['recording'], 'recording.webm', { type: 'video/webm' }), 'screen');
  expect(location.replace).toHaveBeenCalledWith('#/studio');
  expect(location.hash).toBe('#/cloud');
});

it('replaces the screen that made the project, so leaving the editor goes Home', async () => {
  const { openCamera, openProject, goHome } = await load();
  openCamera();
  openProject('p_1', { replace: true });
  expect(location.replace).toHaveBeenCalledWith('#/p/p_1');
  expect(location.hash).toBe('#/camera');
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).toHaveBeenCalledTimes(1);
});

it('still pushes a project that is opened from Home', async () => {
  const { openProject } = await load();
  openProject('p_2');
  expect(location.hash).toBe('#/p/p_2');
  expect(location.replace).not.toHaveBeenCalled();
});

it('keeps the cloud entry eligible after returning from its project', async () => {
  const { openCloud, openProject, goHome } = await load();
  openCloud();
  window.dispatchEvent(new Event('hashchange'));
  openProject('p_3');
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledOnce();

  location.hash = '#/cloud';
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledTimes(2);
  expect(location.replace).not.toHaveBeenCalled();
});

it('restores a directly opened cloud entry without rewinding into external history', async () => {
  location.hash = '#/cloud';
  history.replaceState({ cloudPosition: { prefix: 'folder/' } }, '');
  const { openProject, goHome } = await load();
  openProject('p_4');
  const cloudState = vi.mocked(history.replaceState).mock.calls.at(-2)?.[0];
  const projectState = history.state;
  expect(cloudState.cloudPosition).toEqual({ prefix: 'folder/' });
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledOnce();

  history.replaceState(cloudState, '');
  location.hash = '#/cloud';
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).toHaveBeenCalledWith('#/');

  // Forward to the project and Back to cloud must restore each entry's policy.
  history.replaceState(projectState, '');
  location.hash = '#/p/p_4';
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledTimes(2);
  history.replaceState(cloudState, '');
  location.hash = '#/cloud';
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(history.back).toHaveBeenCalledTimes(2);
  expect(location.replace).toHaveBeenCalledTimes(2);
});

it('restores cloud return eligibility from its marker on reload', async () => {
  history.replaceState({ reelforgeCloudCanGoBack: true }, '');
  location.hash = '#/cloud';
  const { goHome } = await load();
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).not.toHaveBeenCalled();
});

it('restores a cloud marker when Forward makes that entry current', async () => {
  location.hash = '#/';
  const { goHome: goForwardCloudHome } = await load();
  history.replaceState({ reelforgeCloudCanGoBack: true }, '');
  location.hash = '#/cloud';
  window.dispatchEvent(new Event('hashchange'));
  goForwardCloudHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).not.toHaveBeenCalled();
});

it('restores an opened-project marker after reloading the editor route', async () => {
  location.hash = '#/p/p_cloud';
  history.replaceState({ reelforgeCloudProject: true }, '');
  const { goHome } = await load();
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).not.toHaveBeenCalled();
});

it('falls back to Home for a directly opened project without a cloud marker', async () => {
  location.hash = '#/p/p_direct';
  const { goHome } = await load();
  goHome();
  expect(location.replace).toHaveBeenCalledWith('#/');
  expect(history.back).not.toHaveBeenCalled();
});

it('goes Home by replacing when the screen was opened directly', async () => {
  const { goHome } = await load();
  goHome();
  expect(location.replace).toHaveBeenCalledWith('#/');
  expect(history.back).not.toHaveBeenCalled();
});

it('ignores repeated goHome requests until the first history navigation settles', async () => {
  const { goHome, openCloud } = await load();
  openCloud();
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  goHome();
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).not.toHaveBeenCalled();
});

it('settles a history traversal to an entry with the same hash', async () => {
  vi.useFakeTimers();
  const { goHome, openCloud } = await load();
  openCloud();
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  history.replaceState({ reelforgeCloudCanGoBack: true }, '');
  window.dispatchEvent(new Event('popstate'));
  vi.advanceTimersByTime(1500);
  expect(location.replace).not.toHaveBeenCalled();
  goHome();
  expect(history.back).toHaveBeenCalledTimes(2);
});

it('falls back to replacing Home if history.back produces no navigation event', async () => {
  vi.useFakeTimers();
  const { goHome, openCloud } = await load();
  openCloud();
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  vi.advanceTimersByTime(1500);
  expect(history.back).toHaveBeenCalledOnce();
  expect(location.replace).toHaveBeenCalledWith('#/');
});

it('stops expecting an earlier screen once Home is showing again', async () => {
  const { openCloud, goHome } = await load();
  openCloud();
  location.hash = '#/';
  window.dispatchEvent(new Event('hashchange'));
  goHome();
  expect(location.replace).toHaveBeenCalledWith('#/');
  expect(history.back).not.toHaveBeenCalled();
});
