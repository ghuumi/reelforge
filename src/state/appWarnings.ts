export const APP_WARNING_PREFERENCE_KEY = 'rf-app-warnings';

export type AppWarningPreference = 'ask' | 'show' | 'hide';

const listeners = new Set<() => void>();
let sessionPreference: 'show' | 'hide' | null = null;

function parsePreference(value: string | null): AppWarningPreference {
  return value === 'show' || value === 'hide' ? value : 'ask';
}

/** Reads the remembered choice, defaulting to a first-time question. */
export function readAppWarningPreference(): AppWarningPreference {
  if (sessionPreference) return sessionPreference;
  try {
    return parsePreference(localStorage.getItem(APP_WARNING_PREFERENCE_KEY));
  } catch {
    return 'ask';
  }
}

/** Saves the choice without making blocked browser storage fatal. */
export function saveAppWarningPreference(preference: 'show' | 'hide'): void {
  try {
    localStorage.setItem(APP_WARNING_PREFERENCE_KEY, preference);
    sessionPreference = null;
  } catch {
    sessionPreference = preference;
  }
  for (const listener of listeners) listener();
}

/** Keeps warning surfaces and Settings in step after a choice or another-tab change. */
export function subscribeAppWarnings(listener: () => void): () => void {
  listeners.add(listener);
  const storageChanged = (event: StorageEvent) => {
    if (event.key === APP_WARNING_PREFERENCE_KEY || event.key === null) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', storageChanged);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', storageChanged);
  };
}
