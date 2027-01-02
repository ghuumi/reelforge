/**
 * Browser and Capacitor entry point.
 *
 * Global appearance and keyboard state are initialized before React mounts so
 * pre-paint theming and virtual-keyboard sizing are available to every
 * screen. The PWA update bridge is installed only in browser builds; Capacitor
 * builds are replaced by installing a new APK, so caching another web bundle in
 * the WebView would add an unrelated update path.
 */
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';

// Text fonts (subsets load on demand through unicode-range).
import '@fontsource/montserrat/600.css';
import '@fontsource/montserrat/800.css';
import '@fontsource/montserrat/900.css';
import '@fontsource/montserrat/600-italic.css';
import '@fontsource/montserrat/800-italic.css';
import '@fontsource/montserrat/900-italic.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/800.css';
import '@fontsource/inter/400-italic.css';
import '@fontsource/inter/600-italic.css';
import '@fontsource/inter/800-italic.css';
import '@fontsource/poppins/500.css';
import '@fontsource/poppins/700.css';
import '@fontsource/poppins/900.css';
import '@fontsource/poppins/500-italic.css';
import '@fontsource/poppins/700-italic.css';
import '@fontsource/poppins/900-italic.css';
import '@fontsource/anton/400.css';
import '@fontsource/bebas-neue/400.css';
import '@fontsource/oswald/500.css';
import '@fontsource/oswald/700.css';
import '@fontsource/bangers/400.css';
import '@fontsource/permanent-marker/400.css';
import '@fontsource/pacifico/400.css';
import '@fontsource/lobster/400.css';
import '@fontsource/playfair-display/700.css';
import '@fontsource/playfair-display/900.css';
import '@fontsource/playfair-display/700-italic.css';
import '@fontsource/playfair-display/900-italic.css';
import '@fontsource/roboto-mono/500.css';
import '@fontsource/roboto-mono/700.css';
import '@fontsource/roboto-mono/500-italic.css';
import '@fontsource/roboto-mono/700-italic.css';

import './styles.css';
import { App } from './App';
import { useApp } from './state/app';
import { restoreBrowseConnection } from './lib/cloud/authentication/cloudAccess';
import { startAutomaticBackupScheduler } from './lib/backup/autoBackup';
import { startAndroidReleaseFeed } from './lib/updates/releaseFeed';
import { trackKeyboard } from './lib/platform/device';
import { startNativeLibraryMirror } from './lib/library/libraryMirror';
import { isCurrentMovedWebOrigin } from './lib/legacy/legacy';
import { installLegacyMoveReceiver } from './lib/legacy/legacyMove';
import { isNativeApp } from './lib/shared/util';
import { initTheme } from './state/appearance/theme';
import { toast } from './state/editor/store';

initTheme();
trackKeyboard();
startNativeLibraryMirror();
startAndroidReleaseFeed();
// The move page at ReelForge's old address hands its backup to this window (see lib/legacy/legacyMove.ts).
if (!isNativeApp() && isCurrentMovedWebOrigin()) installLegacyMoveReceiver();
void restoreBrowseConnection()
  .catch(() => toast('Could not restore the cloud connection. Open Settings and sign in again.', 'error'))
  .finally(() => { startAutomaticBackupScheduler(); });

// The Android app updates by installing a new APK, so it doesn't use the offline service worker.
const updateSW = isNativeApp()
  ? null
  : registerSW({
      // Expose Workbox's refresh action through the Zustand app store so the
      // Home screen can present an update without coupling this entry point to UI.
      onNeedRefresh() {
        useApp.setState({ needRefresh: true });
      },
      onRegisteredSW(_url, reg) {
        // Installed apps can stay open for days; look for updates every hour.
        if (reg) setInterval(() => void reg.update().catch(() => undefined), 60 * 60 * 1000);
      },
      onRegisterError(e) {
        console.warn('Service worker registration failed', e);
      },
    });
if (updateSW) useApp.setState({ updateSW });

// All routed screens and app-wide feedback surfaces share this single React root.
createRoot(document.getElementById('root')!).render(<App />);
