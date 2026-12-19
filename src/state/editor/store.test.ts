import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newProject } from '../../lib/editor/defaults';
import type { LibraryVersion } from '../../lib/library/librarySnapshot';

const harness = vi.hoisted(() => ({
  saveProject: vi.fn<(project: unknown) => Promise<void>>(),
  saveProjectIfVersion: vi.fn<(project: unknown, version: LibraryVersion) => Promise<LibraryVersion>>(),
  getChange: vi.fn<(store: string, key: string) => Promise<{ deleted: boolean; version: { clock: number; actor: string } } | undefined>>(),
  ProjectSaveConflictError: class ProjectSaveConflictError extends Error {
    constructor(readonly deleted: boolean) {
      super('Project save conflict');
    }
  },
}));

vi.mock('../../lib/db', () => ({
  saveProject: harness.saveProject,
  saveProjectIfVersion: harness.saveProjectIfVersion,
  ProjectSaveConflictError: harness.ProjectSaveConflictError,
  db: async () => ({ get: harness.getChange }),
}));

const { drainEditorSaveQueue, flushProjectSaveChecked, flushSave, flushSaveChecked, useEditor } = await import('./store');

beforeEach(() => {
  vi.useFakeTimers();
  harness.saveProject.mockReset();
  harness.saveProjectIfVersion.mockReset();
  harness.getChange.mockReset();
  harness.getChange.mockResolvedValue(undefined);
  useEditor.getState().close();
  useEditor.setState({ toasts: [] });
});

afterEach(() => {
  useEditor.getState().close();
  vi.useRealTimers();
});

describe('editor durable saves', () => {
  it('serializes writes so an older snapshot cannot finish after a newer snapshot', async () => {
    let resolveFirst!: () => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce();

    const project = newProject('First');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'Newest'; });

    flushSave();
    useEditor.getState().apply((draft) => { draft.name = 'Later'; });
    flushSave();

    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));

    resolveFirst();
    await vi.runAllTimersAsync();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));

    expect(harness.saveProject).toHaveBeenCalledTimes(2);
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ name: 'Later' });
  });

  it('waits for a newer edit queued behind an in-flight write before an unchecked read', async () => {
    let resolveFirst!: () => void;
    let resolveLater!: () => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLater = resolve; }));

    const project = newProject('Original');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'First'; });
    flushSave();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));

    let finished = false;
    const drained = drainEditorSaveQueue().finally(() => { finished = true; });
    useEditor.getState().apply((draft) => { draft.name = 'Queued during drain'; });
    resolveFirst();

    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ name: 'Queued during drain' });
    expect(finished).toBe(false);

    resolveLater();
    await drained;
    expect(finished).toBe(true);
  });

  it('advances the editor save version between serialized writes', async () => {
    const first = { clock: 10, actor: 'test' };
    const second = { clock: 11, actor: 'test' };
    const third = { clock: 12, actor: 'test' };
    harness.saveProjectIfVersion.mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    const project = newProject('Versioned');
    useEditor.getState().open(project, first);
    useEditor.getState().apply((draft) => { draft.name = 'First write'; });
    flushSave();
    useEditor.getState().apply((draft) => { draft.name = 'Second write'; });
    flushSave();

    await vi.waitFor(() => expect(harness.saveProjectIfVersion).toHaveBeenCalledTimes(2));
    expect(harness.saveProjectIfVersion.mock.calls.map((call) => call[1])).toEqual([first, second]);
  });

  it('advances a queued project session even after opening another project', async () => {
    const first = { clock: 10, actor: 'test' };
    const second = { clock: 11, actor: 'test' };
    const third = { clock: 12, actor: 'test' };
    harness.saveProjectIfVersion.mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    const projectA = newProject('Project A');
    useEditor.getState().open(projectA, first);
    useEditor.getState().apply((draft) => { draft.name = 'A first edit'; });
    flushSave();
    useEditor.getState().apply((draft) => { draft.name = 'A second edit'; });
    flushSave();
    useEditor.getState().open(newProject('Project B'), { clock: 20, actor: 'test' });

    await vi.waitFor(() => expect(harness.saveProjectIfVersion).toHaveBeenCalledTimes(2));
    expect(harness.saveProjectIfVersion.mock.calls.map((call) => call[1])).toEqual([first, second]);
  });

  it('keeps queued snapshots bound to the version of the editor session that created them', async () => {
    const oldVersion = { clock: 10, actor: 'test' };
    const reopenedVersion = { clock: 20, actor: 'test' };
    harness.saveProjectIfVersion
      .mockResolvedValueOnce({ clock: 11, actor: 'test' })
      .mockResolvedValueOnce({ clock: 21, actor: 'test' });
    const project = newProject('Reopened');
    useEditor.getState().open(project, oldVersion);
    useEditor.getState().apply((draft) => { draft.name = 'Queued before reopen'; });
    flushSave();

    useEditor.getState().open(project, reopenedVersion);
    useEditor.getState().apply((draft) => { draft.name = 'Edited after reopen'; });
    flushSave();

    await vi.waitFor(() => expect(harness.saveProjectIfVersion).toHaveBeenCalledTimes(2));
    expect(harness.saveProjectIfVersion.mock.calls.map((call) => call[1])).toEqual([oldVersion, reopenedVersion]);
  });

  it('notifies and invalidates the active editor when a save confirms project deletion', async () => {
    const version = { clock: 10, actor: 'test' };
    harness.saveProjectIfVersion.mockRejectedValueOnce(new harness.ProjectSaveConflictError(true));
    const project = newProject('Deleted elsewhere');
    useEditor.getState().open(project, version);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved edit'; });
    flushSave();

    await vi.waitFor(() => expect(useEditor.getState().deletedProjectId).toBe(project.id));
    expect(useEditor.getState().project).toBeNull();
    expect(useEditor.getState().toasts).toContainEqual(expect.objectContaining({
      text: expect.stringContaining('deleted elsewhere'),
      kind: 'error',
    }));
    await expect(flushSaveChecked()).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    expect(harness.saveProjectIfVersion).toHaveBeenCalledTimes(1);
  });

  it('does not let an old deletion conflict invalidate a reopened session with the same project ID', async () => {
    let rejectOld!: (error: Error) => void;
    const oldVersion = { clock: 10, actor: 'test' };
    const reopenedVersion = { clock: 20, actor: 'test' };
    harness.saveProjectIfVersion
      .mockImplementationOnce(() => new Promise<LibraryVersion>((_, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ clock: 21, actor: 'test' });
    const project = newProject('Recreated');
    useEditor.getState().open(project, oldVersion);
    useEditor.getState().apply((draft) => { draft.name = 'Old session edit'; });
    flushSave();
    await vi.waitFor(() => expect(rejectOld).toBeDefined());

    useEditor.getState().open(project, reopenedVersion);
    useEditor.getState().apply((draft) => { draft.name = 'Restored project edit'; });
    flushSave();
    rejectOld(new harness.ProjectSaveConflictError(true));

    await vi.waitFor(() => expect(harness.saveProjectIfVersion).toHaveBeenCalledTimes(2));
    expect(useEditor.getState().project?.name).toBe('Restored project edit');
    expect(useEditor.getState().deletedProjectId).toBeNull();
    expect(harness.saveProjectIfVersion.mock.calls.map((call) => call[1])).toEqual([oldVersion, reopenedVersion]);
    expect(useEditor.getState().toasts).toHaveLength(0);
  });

  it('clears an older failure when the newer queued save of the same project succeeds', async () => {
    let rejectFirst!: (error: Error) => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValue();

    useEditor.getState().open(newProject('Original'));
    useEditor.getState().apply((draft) => { draft.name = 'Older'; });
    flushSave();
    useEditor.getState().apply((draft) => { draft.name = 'Newer'; });
    flushSave();

    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));
    rejectFirst(new Error('old write failed'));
    await flushSaveChecked();
    await flushSaveChecked();

    expect(harness.saveProject).toHaveBeenCalledTimes(2);
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ name: 'Newer' });
  });

  it('reports an in-flight failure without retrying it', async () => {
    let rejectWrite!: (error: Error) => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectWrite = reject; }))
      .mockResolvedValue();

    useEditor.getState().open(newProject('Original'));
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved'; });
    flushSave();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));
    const checked = flushSaveChecked();
    const assertion = expect(checked).rejects.toThrow('write failed');
    rejectWrite(new Error('write failed'));
    await assertion;
    await expect(flushSaveChecked()).rejects.toThrow('write failed');
    expect(harness.saveProject).toHaveBeenCalledTimes(1);

    useEditor.getState().apply((draft) => { draft.name = 'Recovered'; });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it('drains an edit queued while a checked flush waits for an in-flight write', async () => {
    let resolveFirst!: () => void;
    let rejectLater!: (error: Error) => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectLater = reject; }))
      .mockResolvedValue();

    const project = newProject('Original');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'First'; });
    flushSave();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));

    let finished = false;
    const checked = flushSaveChecked().finally(() => { finished = true; });
    const assertion = expect(checked).rejects.toThrow('later write failed');
    await Promise.resolve();
    expect(finished).toBe(false);

    useEditor.getState().apply((draft) => { draft.name = 'Queued during flush'; });
    resolveFirst();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));
    expect(finished).toBe(false);
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ name: 'Queued during flush' });

    rejectLater(new Error('later write failed'));
    await assertion;

    useEditor.getState().apply((draft) => { draft.name = 'Recovered'; });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it('drains a queued save without blocking on failure so a later deletion can win', async () => {
    harness.saveProject.mockRejectedValueOnce(new Error('write failed'));
    const project = newProject('Project');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved'; });

    await expect(drainEditorSaveQueue()).resolves.toBeUndefined();
    expect(harness.saveProject).toHaveBeenCalledTimes(1);

    useEditor.getState().close();
    harness.getChange.mockResolvedValue({ deleted: true, version: { clock: 1, actor: 'test' } });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
    expect(harness.saveProject).toHaveBeenCalledTimes(1);
  });

  it('checks only the target project when draining writes before a library update', async () => {
    harness.saveProject.mockRejectedValueOnce(new Error('A failed')).mockResolvedValueOnce();
    const projectA = newProject('Project A');
    const projectB = newProject('Project B');
    useEditor.getState().open(projectA);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved A'; });
    await expect(flushProjectSaveChecked(projectA.id)).rejects.toThrow('A failed');

    useEditor.getState().open(projectB);
    useEditor.getState().apply((draft) => { draft.name = 'Saved B'; });
    await expect(flushProjectSaveChecked(projectB.id)).resolves.toBeUndefined();
    await expect(flushSaveChecked()).rejects.toThrow('A failed');

    useEditor.getState().open(projectA);
    useEditor.getState().apply((draft) => { draft.name = 'Recovered A'; });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it.each([
    { state: 'pending', queued: false },
    { state: 'queued', queued: true },
  ])('retains project A failure when project B is $state', async ({ queued }) => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    harness.saveProject
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve; }))
      .mockResolvedValue();

    const projectA = newProject('Project A');
    const projectB = newProject('Project B');
    useEditor.getState().open(projectA);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved A'; });
    flushSave();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));

    useEditor.getState().open(projectB);
    useEditor.getState().apply((draft) => { draft.name = 'Saved B'; });
    if (queued) flushSave();
    rejectFirst(new Error('A failed'));
    await vi.waitFor(() => expect(useEditor.getState().toasts).toHaveLength(1));

    let finished = false;
    const checked = flushSaveChecked().finally(() => { finished = true; });
    const assertion = expect(checked).rejects.toThrow('A failed');
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));
    expect(finished).toBe(false);
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ id: projectB.id, name: 'Saved B' });
    resolveSecond();
    await assertion;
    await expect(flushSaveChecked()).rejects.toThrow('A failed');
    expect(harness.saveProject).toHaveBeenCalledTimes(2);

    useEditor.getState().open(projectA);
    useEditor.getState().apply((draft) => { draft.name = 'Recovered A'; });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
    expect(harness.saveProject).toHaveBeenCalledTimes(3);
    expect(harness.saveProject.mock.calls[2][0]).toMatchObject({ id: projectA.id, name: 'Recovered A' });
  });

  it('clears only a confirmed deleted project, not a separately renamed project', async () => {
    harness.saveProject.mockRejectedValueOnce(new Error('A failed')).mockRejectedValueOnce(new Error('B failed'));
    const projectA = newProject('Project A');
    const projectB = newProject('Project B');

    useEditor.getState().open(projectA);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved A'; });
    await expect(flushSaveChecked()).rejects.toThrow('A failed');
    useEditor.getState().open(projectB);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved B'; });
    await expect(flushSaveChecked()).rejects.toThrow('A failed');
    useEditor.getState().close();

    harness.getChange.mockImplementation(async (_store, key) =>
      key === `project\u0000${projectA.id}`
        ? { deleted: true, version: { clock: 1, actor: 'test' } }
        : { deleted: false, version: { clock: 1, actor: 'test' } },
    );
    await expect(flushSaveChecked()).rejects.toThrow('B failed');
    harness.getChange.mockResolvedValue({ deleted: true, version: { clock: 1, actor: 'test' } });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it('waits for an in-flight failure before recognizing a deletion', async () => {
    let rejectWrite!: (error: Error) => void;
    harness.saveProject.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectWrite = reject; }));
    const project = newProject('Project');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved'; });
    useEditor.getState().close();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(1));
    harness.getChange.mockResolvedValue({ deleted: true, version: { clock: 1, actor: 'test' } });

    let finished = false;
    const checked = flushSaveChecked().then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    rejectWrite(new Error('write failed'));
    await checked;
    expect(finished).toBe(true);
    expect(harness.getChange).toHaveBeenCalledWith('libraryChanges', `project\u0000${project.id}`);
  });

  it('retains a failure when tombstone lookup fails or the project is still open', async () => {
    harness.saveProject.mockRejectedValueOnce(new Error('write failed'));
    useEditor.getState().open(newProject('Project'));
    useEditor.getState().apply((draft) => { draft.name = 'Unsaved'; });
    // Let the write capture its baseline, then fail the checked-flush lookup.
    harness.getChange.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('read failed'));
    await expect(flushSaveChecked()).rejects.toThrow('write failed');
    harness.getChange.mockResolvedValue({ deleted: true, version: { clock: 1, actor: 'test' } });
    await expect(flushSaveChecked()).rejects.toThrow('write failed');
    useEditor.getState().close();
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it('does not clear a failure while a later write begins during tombstone lookup', async () => {
    let resolveLookup!: (value: { deleted: boolean; version: { clock: number; actor: string } }) => void;
    let rejectLater!: (error: Error) => void;
    harness.saveProject
      .mockRejectedValueOnce(new Error('first failed'))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectLater = reject; }));
    const project = newProject('Project');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'First'; });
    await expect(flushSaveChecked()).rejects.toThrow('first failed');
    useEditor.getState().close();

    harness.getChange.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    const checked = flushSaveChecked();
    const assertion = expect(checked).rejects.toThrow('later failed');
    let finished = false;
    void checked.then(() => { finished = true; }, () => { finished = true; });
    await vi.waitFor(() => expect(resolveLookup).toBeDefined());

    harness.getChange.mockResolvedValue({ deleted: true, version: { clock: 1, actor: 'test' } });
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'Later'; });
    useEditor.getState().close();
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));
    resolveLookup({ deleted: true, version: { clock: 1, actor: 'test' } });
    await Promise.resolve();
    expect(harness.saveProject).toHaveBeenCalledTimes(2);
    expect(finished).toBe(false);
    rejectLater(new Error('later failed'));
    await assertion;
    harness.saveProject.mockResolvedValue();
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'Recovered'; });
    await expect(flushSaveChecked()).resolves.toBeUndefined();
  });

  it('drains a save queued during tombstone lookup before returning', async () => {
    let resolveLookup!: (value: { deleted: boolean; version: { clock: number; actor: string } }) => void;
    let resolveLater!: () => void;
    harness.saveProject
      .mockRejectedValueOnce(new Error('first failed'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLater = resolve; }));
    const project = newProject('Project');
    useEditor.getState().open(project);
    useEditor.getState().apply((draft) => { draft.name = 'First'; });
    await expect(flushSaveChecked()).rejects.toThrow('first failed');
    useEditor.getState().close();

    harness.getChange.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    let finished = false;
    const checked = flushSaveChecked().then(() => { finished = true; });
    await vi.waitFor(() => expect(resolveLookup).toBeDefined());

    useEditor.getState().open(newProject('Other project'));
    useEditor.getState().apply((draft) => { draft.name = 'Queued during lookup'; });
    resolveLookup({ deleted: true, version: { clock: 1, actor: 'test' } });
    await vi.waitFor(() => expect(harness.saveProject).toHaveBeenCalledTimes(2));
    expect(harness.saveProject.mock.calls[1][0]).toMatchObject({ name: 'Queued during lookup' });
    expect(finished).toBe(false);

    resolveLater();
    await checked;
    expect(finished).toBe(true);
  });
});
