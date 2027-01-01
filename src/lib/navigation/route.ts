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
/** Return eligibility belongs to each browser entry so Back and Forward cannot leak it. */
const canGoBackState = 'reelforgeCanGoBack';
/** Older cloud entries are migrated into the per-entry marker above. */
const cloudBackState = 'reelforgeCloudCanGoBack';
const cloudProjectState = 'reelforgeCloudProject';
let backPending = false;
let backTimer: ReturnType<typeof setTimeout> | undefined;
let backHash: string | undefined;

function currentHistoryState(): Record<string, unknown> {
  return typeof history.state === 'object' && history.state !== null
    ? history.state as Record<string, unknown>
    : {};
}

function entryCanGoBack(route = parseRoute(location.hash)) {
  const state = currentHistoryState();
  if (typeof state[canGoBackState] === 'boolean') return state[canGoBackState];
  if (route.name === 'cloud' && typeof state[cloudBackState] === 'boolean') return state[cloudBackState];
  return route.name === 'editor' && state[cloudProjectState] === true;
}

function setEntryCanGoBack(canGoBack: boolean) {
  history.replaceState({ ...currentHistoryState(), [canGoBackState]: canGoBack }, '');
}

function restoreEntryCanGoBack(route = parseRoute(location.hash)) {
  if (typeof currentHistoryState()[canGoBackState] !== 'boolean') {
    const canGoBack = entryCanGoBack(route);
    if (canGoBack || route.name === 'cloud' && typeof currentHistoryState()[cloudBackState] === 'boolean') {
      setEntryCanGoBack(canGoBack);
    }
  }
}

function pushRoute(hash: string) {
  if (location.hash === hash) return;
  location.hash = hash;
  setEntryCanGoBack(true);
}

function replaceRoute(hash: string, canGoBack = entryCanGoBack()) {
  location.replace(hash);
  setEntryCanGoBack(canGoBack);
}

function settleBackNavigation() {
  backPending = false;
  if (backTimer !== undefined) clearTimeout(backTimer);
  backTimer = undefined;
  backHash = undefined;
}

function recoverBackNavigation() {
  const unchanged = location.hash === backHash;
  settleBackNavigation();
  if (unchanged && parseRoute(location.hash).name !== 'home') replaceRoute('#/', false);
}

if (typeof window !== 'undefined') {
  restoreEntryCanGoBack();
  const onNavigation = () => {
    settleBackNavigation();
    const next = parseRoute(location.hash);
    restoreEntryCanGoBack(next);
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
  if (opts.replace) replaceRoute(`#/p/${id}`);
  else pushRoute(`#/p/${id}`);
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
  if (current.name === 'home') pushRoute('#/studio');
  else replaceRoute('#/studio');
}

export function takeStudioSource(): StudioSource | null {
  const source = studioSource;
  studioSource = null;
  return source;
}

/** Opens the studio hash route and records that a previous in-app history entry may be available. */
export function openStudio() {
  studioSource = null;
  pushRoute('#/studio');
}

/** Opens the in-app camera, which makes a new project from what it records. */
export function openCamera() {
  pushRoute('#/camera');
}

/** Opens the explorer for the files in the connected cloud storage. */
export function openCloud() {
  pushRoute('#/cloud');
}

/** Opens the Newsroom. Only Reelly? Experimental has one; elsewhere the route shows Home. */
export function openNewsroom() {
  pushRoute('#/newsroom');
}

/**
 * Returns through history when the current entry records an earlier in-app screen.
 * Otherwise it replaces the hash, avoiding an unexpected jump through an external history entry.
 */
export function goHome() {
  if (backPending) return;
  if (parseRoute(location.hash).name !== 'home' && entryCanGoBack()) {
    backPending = true;
    backHash = location.hash;
    backTimer = setTimeout(recoverBackNavigation, 1500);
    history.back();
  } else {
    replaceRoute('#/', false);
  }
}
