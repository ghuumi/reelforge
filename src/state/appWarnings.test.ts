import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APP_WARNING_PREFERENCE_KEY,
  readAppWarningPreference,
  saveAppWarningPreference,
} from './appWarnings';

afterEach(() => vi.unstubAllGlobals());

describe('app warning preference', () => {
  it('asks until the creator saves a choice', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });

    expect(readAppWarningPreference()).toBe('ask');
    saveAppWarningPreference('show');
    expect(readAppWarningPreference()).toBe('show');
    saveAppWarningPreference('hide');
    expect(readAppWarningPreference()).toBe('hide');
    expect(values.get(APP_WARNING_PREFERENCE_KEY)).toBe('hide');
  });
});
