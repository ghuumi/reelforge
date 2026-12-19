import { throwIfAborted } from '../shared/abort';
import type { LibraryBlobRef, LibraryChunk } from './librarySnapshot';

export interface RecoveryBlob {
  blob: Blob;
  /** Removes the temporary file backing `blob`, once the blob has been stored elsewhere. */
  cleanup(): Promise<void>;
}

/**
 * Rebuilds one recovered file from its chunks, in order. `readChunk` returns a chunk's verified bytes. Where the
 * origin-private file system is available the bytes go to a temporary file there rather than staying in memory.
 */
export async function assembleRecoveryBlob(
  ref: LibraryBlobRef,
  readChunk: (chunk: LibraryChunk) => Promise<Uint8Array<ArrayBuffer>>,
  options: { signal?: AbortSignal; onCopied?: (copied: number, total: number) => void } = {},
): Promise<RecoveryBlob> {
  const total = ref.size;
  let copied = 0;
  const storage = navigator.storage as (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  let directory: FileSystemDirectoryHandle | null = null;
  let name = '';
  let writable: FileSystemWritableFileStream | null = null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];

  if (storage?.getDirectory) {
    try {
      const root = await storage.getDirectory();
      directory = await root.getDirectoryHandle('reelforge-recovery', { create: true });
      name = `${Date.now().toString(36)}-${crypto.randomUUID()}.bin`;
      const file = await directory.getFileHandle(name, { create: true });
      writable = await file.createWritable();
    } catch {
      directory = null;
      name = '';
      writable = null;
    }
  }

  try {
    for (const chunk of ref.chunks) {
      throwIfAborted(options.signal);
      const bytes = await readChunk(chunk);
      if (writable) await writable.write(bytes);
      else chunks.push(bytes);
      copied += bytes.byteLength;
      options.onCopied?.(copied, total);
    }
    if (writable) {
      await writable.close();
      writable = null;
      const handle = await directory!.getFileHandle(name);
      const blob = new Blob([await handle.getFile()], { type: ref.type });
      return {
        blob,
        cleanup: async () => {
          await directory?.removeEntry(name).catch(() => undefined);
        },
      };
    }
    return { blob: new Blob(chunks, { type: ref.type }), cleanup: async () => undefined };
  } catch (error) {
    await writable?.abort().catch(() => undefined);
    if (directory && name) await directory.removeEntry(name).catch(() => undefined);
    throw error;
  }
}
