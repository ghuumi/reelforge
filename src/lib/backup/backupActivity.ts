export type BackupActivityOwner = 'manual' | 'automatic';

const BACKUP_LOCK_NAME = 'reelforge-backup-activity';

let owner: BackupActivityOwner | null = null;

function webLocksUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'SecurityError' || name === 'NotAllowedError' || name === 'NotSupportedError';
}

/** Reserves this page's backup/restore pipeline. The returned release is idempotent. */
export function claimBackupActivity(next: BackupActivityOwner): (() => void) | null {
  if (owner) return null;
  owner = next;
  return makeRelease(next);
}

/**
 * Reserves the backup/restore pipeline across same-origin tabs when Web Locks are
 * available, while retaining the page-local guard on older embedded browsers.
 */
export async function claimBackupActivityCoordinated(next: BackupActivityOwner): Promise<(() => void) | null> {
  const releaseLocal = claimBackupActivity(next);
  if (!releaseLocal) return null;

  let locks: LockManager | undefined;
  try {
    locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  } catch (error) {
    if (webLocksUnavailable(error)) return releaseLocal;
    releaseLocal();
    throw error;
  }
  if (!locks || typeof locks.request !== 'function') return releaseLocal;

  let releaseLock = () => {};
  let acquired = false;
  let released = false;
  const lockReleased = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });

  const release = () => {
    if (released) return;
    released = true;
    releaseLocal();
    if (acquired) releaseLock();
  };

  try {
    return await new Promise<(() => void) | null>((resolve, reject) => {
      void locks.request(BACKUP_LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          releaseLocal();
          resolve(null);
          return;
        }
        acquired = true;
        resolve(release);
        await lockReleased;
      }).catch((error: unknown) => {
        if (acquired) release();
        reject(error);
      });
    });
  } catch (error) {
    if (!acquired && webLocksUnavailable(error)) return releaseLocal;
    if (acquired) release();
    else releaseLocal();
    throw error;
  }
}

function makeRelease(next: BackupActivityOwner): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (owner === next) owner = null;
  };
}

/** Current page's owner, used by schedule checks and actionable conflict messages. */
export const backupActivityOwner = (): BackupActivityOwner | null => owner;

