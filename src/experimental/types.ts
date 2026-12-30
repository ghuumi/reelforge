import type { ComponentType } from 'react';
import type { BackupExtra } from '../lib/backup/backup';
import type { LibrarySettings } from '../lib/cloud/storage/cloudLibrary';

/** A feature Reelly? Experimental is trying, as its Experimental features sheet lists it. */
export interface ExperimentalFeature {
  id: string;
  name: string;
  /** One or two sentences: what it does and how to try it. */
  description: string;
}

/**
 * Everything the rest of the app sees of the Experimental features section, through `@experimental`. The
 * experimental build gets ./index.ts and every other build gets ./off.ts, so both must give the same shape.
 */
export interface Experimental {
  /** The home screen header's button for the Experimental features sheet; null outside the experimental build. */
  HomeButton: ComponentType | null;
  /** Streamlined cloud library connect on the Connect cloud library sheet; null outside the experimental build. */
  LibraryConnect: {
    /** Settings for a pasted or scanned setup code, or a library address. */
    resolve(text: string, signal?: AbortSignal): Promise<LibrarySettings>;
    /** Fills the setup field from Stream Studio's QR code; renders nothing where the camera can't read QR codes. */
    ScanButton: ComponentType<{ disabled?: boolean; onScan: (code: string) => void }>;
  } | null;
  /**
   * The Newsroom: a presenter's desk with a show rundown, scripts, a teleprompter and recording, opened from Home.
   * Null outside the experimental build, where there is no Newsroom to open and no button for it.
   */
  Newsroom: {
    /** The screen for the `#/newsroom` route. */
    Screen: ComponentType;
    /** Home's button for it, laid out like the other buttons in Home's actions. */
    HomeButton: ComponentType;
  } | null;
  /**
   * The data experimental features keep of their own, which a backup carries and a restore merges back (see
   * `BackupExtra`): the Newsroom's shows, scripts and takes. Empty outside the experimental build.
   */
  BackupExtras: readonly BackupExtra[];
}
