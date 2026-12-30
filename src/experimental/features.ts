import type { ExperimentalFeature } from './types';

/**
 * What Reelly? Experimental is trying, in the order its Experimental features sheet lists them. Add a feature
 * when it's ready to try, and take it out when it moves to the public app.
 */
export const FEATURES: readonly ExperimentalFeature[] = [
  {
    id: 'library-quick-connect',
    name: 'Quicker cloud library connect',
    description:
      "In Settings → Cloud storage, scan the QR code from Stream Studio's Use this library in Reelly? card, or type just the library address instead of pasting the setup code. Address-only connect needs a library set up or updated with Stream Studio's latest setup script.",
  },
  {
    id: 'newsroom',
    name: 'Newsroom',
    description:
      "On Home, open the Newsroom to plan a show as a rundown of stories and write a script for each. Record a story while its script scrolls on a teleprompter that isn't in the recording, redo takes, then send a story or the whole show to the editor.",
  },
];
