/**
 * Hash-based application routing with a small React subscription bridge.
 *
 * Hash URLs work in static/PWA deployments without server rewrites. This module owns only route
 * transitions and browser history; screens perform the data loading for their selected project.
 */
import { useSyncExternalStore } from 'react';

/** Reachable top-level routes; project-specific URLs carry the stable project ID in the hash. */
export type Route =
  | { name: 'home' }
  | { name: 'editor'; id: string }
  | { name: 'studio' }
  | { name: 'camera' }
  | { name: 'cloud' }
  | { name: 'newsroom' };

/** Parses a location hash, falling back to Home for unknown or incomplete paths. */
export function parseRoute(hash: string): Route {
  if (/^#\/studio\b/.test(hash)) return { name: 'studio' };
  if (/^#\/camera\b/.test(hash)) return { name: 'camera' };
  if (/^#\/cloud\b/.test(hash)) return { name: 'cloud' };
  if (/^#\/newsroom\b/.test(hash)) return { name: 'newsroom' };
  const m = /^#\/p\/([\w-]+)/.exec(hash);
  return m ? { name: 'editor', id: m[1] } : { name: 'home' };
}

/** Current route snapshot consumed by `useSyncExternalStore`. */
let current: Route = typeof location !== 'undefined' ? parseRoute(location.hash) : { name: 'home' };
/** Subscribers notified only after the hash changes to a meaningfully different route. */
const listeners = new Set<() => void>();
/** Whether the current screen has a previous in-app entry to return to. */
let pushedFromHome = false;
/** A history traversal is asynchronous; coalesce repeated requests until it settles. */
let homeNavigationPending = false;
let homeNavigationTimer: ReturnType<typeof setTimeout> | undefined;
let homeNavigationHash: string | undefined;
const cloudBackState = 'reelforgeCloudCanGoBack';
const cloudProjectState = 'reelforgeCloudProject';

function markHistoryState(key: string, value: boolean) {
  const state = typeof history.state === 'object' && history.state !== null ? history.state : {};
  history.replaceState({ ...state, [key]: value }, '');
}

function settleHomeNavigation() {
  homeNavigationPending = false;
  if (homeNavigationTimer !== undefined) clearTimeout(homeNavigationTimer);
  homeNavigationTimer = undefined;
  homeNavigationHash = undefined;
}

function recoverHomeNavigation() {
  const unchanged = location.hash === homeNavigationHash;
  settleHomeNavigation();
  if (unchanged && parseRoute(location.hash).name !== 'home') location.replace('#/');
}

if (typeof window !== 'undefined') {
  if (current.name === 'cloud') {
    const saved = history.state?.[cloudBackState];
    if (typeof saved === 'boolean') pushedFromHome = saved;
  } else if (current.name === 'editor' && history.state?.[cloudProjectState] === true) {
    pushedFromHome = true;
  }

  const onNavigation = () => {
    settleHomeNavigation();
    const next = parseRoute(location.hash);
    if (next.name === 'home') pushedFromHome = false;
    else if (next.name === 'cloud') {
      const saved = history.state?.[cloudBackState];
      if (typeof saved === 'boolean') pushedFromHome = saved;
    }
    else if (next.name === 'editor' && history.state?.[cloudProjectState] === true) {
      pushedFromHome = true;
    }
    if (next.name !== current.name || (next.name === 'editor' && current.name === 'editor' && next.id !== current.id)) {
      current = next;
      listeners.forEach((l) => l());
    }
  };
  window.addEventListener('popstate', onNavigation);
  window.addEventListener('hashchange', onNavigation);
}

/**
 * Registers a React external-store listener and supplies its unsubscription cleanup.
 * The module-level listener set avoids routing state living in a React provider.
 */
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * Subscribes a React component to the current route snapshot.
 * Only actual route-name/project-ID changes trigger external-store updates.
 */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => current);
}

/**
 * Opens a project by appending a hash-history entry from the current screen.
 * The entry is marked as having a previous in-app screen so `goHome` can try one history rewind.
 *
 * `replace` swaps the current entry instead, for a screen that should not be revisited (such as the camera):
 * leaving the editor then goes Home, not back to the recording screen. Cloud files keeps its entry and view
 * state, so leaving a project returns to the selected folder and list position.
 * Close any sheet first, since its history entry is the one a replace would take.
 */
export function openProject(id: string, opts: { replace?: boolean } = {}) {
  const fromCloud = !opts.replace && parseRoute(location.hash).name === 'cloud';
  if (fromCloud) {
    const state = typeof history.state === 'object' && history.state !== null ? history.state : {};
    history.replaceState({ ...state, [cloudBackState]: pushedFromHome }, '');
  }
  pushedFromHome = true;
  if (opts.replace) location.replace(`#/p/${id}`);
  else {
    location.hash = `#/p/${id}`;
    if (fromCloud) markHistoryState(cloudProjectState, true);
  }
}

type StudioSource = { file: File; from: 'cloud' | 'screen' };
let studioSource: StudioSource | null = null;

/** Hands a one-time file to Studio; the file never goes into history or storage. */
export function openStudioSource(file: File, from: StudioSource['from']) {
  studioSource = { file, from };
  if (current.name === 'studio') {
    window.dispatchEvent(new Event('reelforgeStudioSource'));
    return;
  }
  pushedFromHome = true;
  if (current.name === 'home') location.hash = '#/studio';
  else location.replace('#/studio');
}

export function takeStudioSource(): StudioSource | null {
  const source = studioSource;
  studioSource = null;
  return source;
}

/** Opens the studio hash route and records that a previous in-app history entry may be available. */
export function openStudio() {
  studioSource = null;
  pushedFromHome = true;
  location.hash = '#/studio';
}

/** Opens the in-app camera, which makes a new project from what it records. */
export function openCamera() {
  pushedFromHome = true;
  location.hash = '#/camera';
}

/** Opens the explorer for the files in the connected cloud storage. */
export function openCloud() {
  pushedFromHome = true;
  location.hash = '#/cloud';
  markHistoryState(cloudBackState, true);
}

/** Opens the Newsroom. Only Reelly? Experimental has one; elsewhere the route shows Home. */
export function openNewsroom() {
  pushedFromHome = true;
  location.hash = '#/newsroom';
}

/**
 * Returns to Home through history when this module opened a detail screen from Home.
 * Otherwise it replaces the hash, avoiding an unexpected jump through an external history entry.
 * A cloud entry restores its own marker when returning from a project.
 */
export function goHome() {
  if (homeNavigationPending) return;
  if (pushedFromHome) {
    homeNavigationPending = true;
    pushedFromHome = false;
    homeNavigationHash = location.hash;
    homeNavigationTimer = setTimeout(recoverHomeNavigation, 1500);
    history.back();
  } else {
    location.replace('#/');
  }
}
