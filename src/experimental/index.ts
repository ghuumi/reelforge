/**
 * `@experimental` in Reelly? Experimental (`--mode experimental`): the Experimental features section. Only that
 * build includes anything from this folder (see README.md here); every other build gets ./off.ts instead.
 */
import { ExperimentalButton } from './ExperimentalSheet';
import { LibraryScanButton } from './library/LibraryScanButton';
import { resolveLibrarySetup } from './library/libraryConnect';
import { newsroomBackup } from './newsroom/storage/backup';
import { NewsroomButton } from './newsroom/NewsroomButton';
import { NewsroomScreen } from './newsroom/NewsroomScreen';
import type { Experimental } from './types';

export const experimental: Experimental = {
  HomeButton: ExperimentalButton,
  LibraryConnect: { resolve: resolveLibrarySetup, ScanButton: LibraryScanButton },
  Newsroom: { Screen: NewsroomScreen, HomeButton: NewsroomButton },
  BackupExtras: [newsroomBackup],
};
