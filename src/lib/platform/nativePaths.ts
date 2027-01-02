const APP_PACKAGE = 'io.github.monicariverawork.reelforge';
const LEGACY_APP_PACKAGE = 'io.github.ghuumiruma.reelforge';
export type AndroidEdition = 'stable' | 'experimental';

const ANDROID_EDITION: AndroidEdition =
  typeof __ANDROID_EDITION__ === 'string' ? __ANDROID_EDITION__ : 'stable';

/** Package ID whose Documents entries this web bundle may own and recover. */
export function nativeRecoveryPackage(edition: AndroidEdition): string {
  return edition === 'experimental' ? `${APP_PACKAGE}.experimental` : APP_PACKAGE;
}

/** The short-lived public-alias install, read only and only for the matching edition. */
export function nativeLegacyRecoveryPackage(edition: AndroidEdition): string {
  return edition === 'experimental' ? `${LEGACY_APP_PACKAGE}.experimental` : LEGACY_APP_PACKAGE;
}

/** Legacy shared location used before recovery snapshots became package-scoped. */
export const NATIVE_LIBRARY_LEGACY_DIRECTORY = 'ReelForge/Library';
export const NATIVE_LIBRARY_LEGACY_MANIFEST = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/manifest.json`;
export const NATIVE_LIBRARY_LEGACY_FILE = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/ReelForge-library.rfbackup`;
export const NATIVE_LIBRARY_LEGACY_HEADS = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/heads`;
export const NATIVE_LIBRARY_LEGACY_CHUNKS = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/chunks`;
export const NATIVE_LIBRARY_LEGACY_CHUNK_PREFIX = `${NATIVE_LIBRARY_LEGACY_CHUNKS}/`;

/** Recovery directory for the package that owns this Capacitor build. */
export function nativeLibraryDirectoryForEdition(edition: AndroidEdition): string {
  return `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/${nativeRecoveryPackage(edition)}`;
}

export const NATIVE_LIBRARY_PACKAGE = nativeRecoveryPackage(ANDROID_EDITION);
export const NATIVE_LIBRARY_ALIAS_PACKAGE = nativeLegacyRecoveryPackage(ANDROID_EDITION);
export const NATIVE_STORAGE_ROOT = 'ReelForge';
export const NATIVE_LIBRARY_DIRECTORY = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/${NATIVE_LIBRARY_PACKAGE}`;
export const NATIVE_LIBRARY_MANIFEST = `${NATIVE_LIBRARY_DIRECTORY}/manifest.json`;
export const NATIVE_LIBRARY_CHUNKS = `${NATIVE_LIBRARY_DIRECTORY}/chunks`;
export const NATIVE_LIBRARY_HEADS = `${NATIVE_LIBRARY_DIRECTORY}/heads`;
export const NATIVE_LIBRARY_CHUNK_PREFIX = `${NATIVE_LIBRARY_CHUNKS}/`;
export const NATIVE_LIBRARY_ALIAS_DIRECTORY = `${NATIVE_LIBRARY_LEGACY_DIRECTORY}/${NATIVE_LIBRARY_ALIAS_PACKAGE}`;
export const NATIVE_LIBRARY_ALIAS_MANIFEST = `${NATIVE_LIBRARY_ALIAS_DIRECTORY}/manifest.json`;
export const NATIVE_LIBRARY_ALIAS_HEADS = `${NATIVE_LIBRARY_ALIAS_DIRECTORY}/heads`;
export const NATIVE_LIBRARY_ALIAS_CHUNKS = `${NATIVE_LIBRARY_ALIAS_DIRECTORY}/chunks`;
export const NATIVE_LIBRARY_ALIAS_CHUNK_PREFIX = `${NATIVE_LIBRARY_ALIAS_CHUNKS}/`;

/** Automatic archives live below the installed edition's package-owned Documents directory. */
export function nativeBackupDirectoryForEdition(edition: AndroidEdition): string {
  return `${NATIVE_STORAGE_ROOT}/Backups/${nativeRecoveryPackage(edition)}`;
}

export const NATIVE_BACKUP_DIRECTORY = nativeBackupDirectoryForEdition(ANDROID_EDITION);
