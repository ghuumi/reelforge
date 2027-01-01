import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('location', { hash: '', replace: vi.fn() });
  vi.stubGlobal('history', { back: vi.fn() });
});

afterEach(() => vi.unstubAllGlobals());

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

it('goes Home by replacing when the screen was opened directly', async () => {
  const { goHome } = await load();
  goHome();
  expect(location.replace).toHaveBeenCalledWith('#/');
  expect(history.back).not.toHaveBeenCalled();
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
