import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import config from '../../../capacitor.config';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

// These are the original installed identities. Android updates only when the package and certificate match,
// and a renamed package becomes a second app with a separate IndexedDB.
const APP_ID = 'io.github.monicariverawork.reelforge';
const JAVA_DIR = `android/app/src/main/java/${APP_ID.replace(/\./g, '/')}`;

describe('Android update identity', () => {
  it('requests APK installation only for the Stable release build', () => {
    const sharedManifest = read('android/app/src/main/AndroidManifest.xml');
    const releaseManifest = read('android/app/src/release/AndroidManifest.xml');
    const experimentalManifestPath = 'android/app/src/experimental/AndroidManifest.xml';
    const experimentalManifest = existsSync(new URL(experimentalManifestPath, root))
      ? read(experimentalManifestPath)
      : '';
    expect(sharedManifest).not.toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    expect(releaseManifest).toContain('<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />');
    expect(experimentalManifest).not.toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    expect(read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`))
      .toContain('Only the Stable package can install this release.');
  });

  it('keeps one package id everywhere', () => {
    expect(config.appId).toBe(APP_ID);
    const gradle = read('android/app/build.gradle');
    expect(gradle).toContain(`applicationId "${APP_ID}"`);
    expect(gradle).toContain(`namespace = "${APP_ID}"`);
    expect(gradle).toContain(`appAuthRedirectScheme: "${APP_ID}"`);
    expect(gradle).toContain(`appAuthRedirectScheme: "${APP_ID}.experimental"`);
    const strings = read('android/app/src/main/res/values/strings.xml');
    expect(strings).toContain(`<string name="package_name">${APP_ID}</string>`);
    expect(strings).toContain(`<string name="custom_url_scheme">${APP_ID}</string>`);
  });

  // The manifest names its classes relative to the namespace (".MainActivity"), so a class in any other package
  // would crash the app when it starts.
  it('keeps every Java class in the namespace package', () => {
    const files = readdirSync(new URL(`${JAVA_DIR}/`, root)).filter((name) => name.endsWith('.java'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(read(`${JAVA_DIR}/${file}`).split(/\r?\n/)[0]).toBe(`package ${APP_ID};`);
    }
  });

  it('numbers each build above the last so it installs as an update', () => {
    const gradle = read('android/app/build.gradle');
    expect(gradle).toMatch(/versionCode\(\(System\.getenv\("VERSION_CODE"\)/);
    const android = read('.github/workflows/android.yml');
    const experimental = read('.github/workflows/experimental.yml');
    for (const workflow of [android, experimental]) {
      expect(workflow).toContain('code=$((GITHUB_RUN_NUMBER + VERSION_CODE_OFFSET))');
      expect(workflow).toContain('echo "APP_VERSION_CODE=$code" >> "$GITHUB_ENV"');
    }
    expect(android).toContain('VERSION_CODE: ${{ env.APP_VERSION_CODE }}');
    expect(android).toContain('VERSION_NAME: 1.${{ env.APP_VERSION_CODE }}');
    expect(experimental).toContain('VERSION_CODE: ${{ env.APP_VERSION_CODE }}');
    expect(experimental).toContain('VERSION_NAME: 1.${{ env.APP_VERSION_CODE }}');
  });
});

describe('Reelly? in private storage', () => {
  const workflow = read('.github/workflows/android.yml').replace(/\r\n/g, '\n');
  const job = workflow.slice(workflow.indexOf('\n  storage:'));

  it('uploads only main builds, through the environment Azure trusts', () => {
    expect(job).toContain('needs: sign');
    expect(job).toContain("if: ${{ github.ref == 'refs/heads/main' }}");
    expect(job).toMatch(/^ {4}environment: experimental$/m);
    expect(job).toContain(`EXPECTED_PACKAGE: ${APP_ID}\n`);
    expect(job).toContain('CERT_SHA256: ${{ needs.sign.outputs.cert }}');
  });

  it('keeps each build under its version and refreshes the latest aliases, details last', () => {
    expect(job).toContain('versioned_apk="ReelForge-$version_name.apk"');
    const order = [
      'upload "$apk" "$versioned_apk"',
      'upload "$apk" "$apk"',
      'upload "$details" "$versioned_details"',
      'upload "$details" "$details"',
    ].map((line) => job.indexOf(line));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('Reelly? Experimental', () => {
  // The suffix keeps Experimental separate from stable while retaining the original package established on phones.
  it('keeps the established separate app identity', () => {
    expect(read('android/app/build.gradle')).toMatch(/experimental \{[^}]*applicationIdSuffix "\.experimental"/);
    const workflow = read('.github/workflows/experimental.yml');
    expect(workflow).toContain('./gradlew assembleExperimental');
    expect(workflow).toContain(`EXPECTED_PACKAGE: ${APP_ID}.experimental`);
  });

  it('builds an unsigned APK at the stable output path without a signing key', () => {
    const gradle = read('android/app/build.gradle');
    expect(gradle).toContain('signingConfig System.getenv("ANDROID_KEYSTORE_FILE") ? signingConfigs.release : null');
    expect(gradle).toContain('outputFileName = "app-${variant.buildType.name}.apk"');
  });
});

describe('Android workflow trust boundaries', () => {
  const android = read('.github/workflows/android.yml').replace(/\r\n/g, '\n');
  const build = android.slice(android.indexOf('\n  apk:'), android.indexOf('\n  sign:'));
  const signing = android.slice(android.indexOf('\n  sign:'), android.indexOf('\n  storage:'));
  const storage = android.slice(android.indexOf('\n  storage:'));

  it('keeps all repository-controlled build and test work away from secrets', () => {
    expect(build).not.toContain('${{ secrets.');
    expect(build).not.toContain('id-token: write');
    expect(build).not.toContain('environment:');
  });

  it('requires protected jobs to operate on artifacts without source execution', () => {
    expect(signing).toMatch(/^ {4}environment: android-release$/m);
    expect(storage).toMatch(/^ {4}environment: experimental$/m);
    for (const job of [signing, storage]) {
      expect(job).not.toMatch(/actions\/checkout|npm (ci|run|test)|\.\/gradlew|scripts\//);
    }
    expect(signing).toContain('name: ReelForge-android-unsigned');
    expect(storage).toContain('name: ReelForge-android-signed');
  });
});

describe('Android data origin', () => {
  // The WebView keeps projects in IndexedDB keyed by the page origin, https://localhost.
  it('pins the origin the app is served from', () => {
    expect(config.server?.androidScheme).toBe('https');
    expect(config.server?.hostname).toBe('localhost');
    expect(config.server?.url).toBeUndefined();
  });

  it('does not expose release WebViews to remote debugging', () => {
    expect(config.android?.webContentsDebuggingEnabled).toBe(false);
    const android = read('.github/workflows/android.yml');
    expect(android.match(/CAPACITOR_WEBVIEW_DEBUG=1/g)).toHaveLength(1);
    expect(android.slice(android.indexOf('\n  apk:'))).not.toContain('CAPACITOR_WEBVIEW_DEBUG');
    expect(read('.github/workflows/experimental.yml')).not.toContain('CAPACITOR_WEBVIEW_DEBUG');
  });

  it('offers to keep app data when the app is uninstalled', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    expect(manifest).toMatch(/<application[^>]*android:hasFragileUserData="true"/);
  });

  it('registers the native library bridge', () => {
    const activity = read(`${JAVA_DIR}/MainActivity.java`);
    expect(activity).toContain('registerPlugin(ReelForgeLibraryPlugin.class)');
  });

  // Updating keeps the retired downloader's jobs and files, and no screen is left that could cancel them.
  it('cleans up after the retired background downloader', () => {
    expect(read(`${JAVA_DIR}/MainActivity.java`)).toContain('LegacyBackgroundDownloadMigration.run(app)');
    const cleanup = read(`${JAVA_DIR}/LegacyBackgroundDownloadMigration.java`);
    expect(cleanup).toContain('PREFERENCES = "reelforge_downloads"');
    expect(cleanup).toContain('downloads.remove(ids)');
  });

  it('routes Android Back and opens app settings for the installed package', () => {
    const activity = read(`${JAVA_DIR}/MainActivity.java`);
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    expect(activity).toContain('registerPlugin(ReelForgeSystemPlugin.class)');
    expect(activity).toContain('getOnBackPressedDispatcher().addCallback');
    expect(activity).toContain('triggerWindowJSEvent("reelforgeBack")');
    expect(system).toContain('Settings.ACTION_APPLICATION_DETAILS_SETTINGS');
    expect(system).toContain('getContext().getPackageName()');
    expect(system).toContain('info.getLongVersionCode()');
    expect(system).toContain('SigningInfo signing = info.signingInfo');
    expect(system).toContain('signing.hasMultipleSigners()');
    expect(system).toContain('signers == null || signers.length != 1');
    expect(system).toContain('Intent.ACTION_VIEW');
    expect(system).toContain('"/ghuumi/reelforge/releases/tag/android-latest"');
    expect(system).toContain('"https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk"');
    expect(system).toContain('downloadRelease(pending, size, hash)');
    expect(system).toContain('verifyRelease(file, version, certificate)');
    expect(system).toContain('FileProvider.getUriForFile');
    expect(system).toContain('releaseWorker.execute(() ->');
    expect(system).toContain('releaseWorker.shutdownNow()');
  });

  it('retains connect/read inactivity timeouts during release downloads', () => {
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    expect(system).toContain('connection.setConnectTimeout(Math.min(20_000, remaining))');
    expect(system).toContain('RELEASE_INACTIVITY_TIMEOUT_MS');
    expect(system).toContain('connection.setReadTimeout(Math.min(RELEASE_INACTIVITY_TIMEOUT_MS, remaining))');
  });

  // Validation failures refresh stale metadata; network failures do not, so a size mismatch must never look like one.
  it('reports a short body that ends without a declared length as a metadata mismatch', () => {
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    expect(system).toMatch(
      /if \(total < expectedSize\) \{\s*\/\/[^\r\n]*\s*if \(contentLength < 0\) throw new ReleaseValidationException\("Release size does not match metadata\."\);\s*throw new IOException\("Release download ended before all bytes arrived\."\);\s*\}/,
    );
    expect(system).toContain('if (contentLength >= 0 && contentLength != expectedSize) {');
  });

  it('defers the verified installer handoff across pause and cancels it on destruction', () => {
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    expect(system).toContain('getBridge().executeOnMainThread(this::resumeReleaseHandoffs)');
    expect(system).toMatch(/handleOnPause\(\) \{\s*activityResumed = false;/);
    expect(system).toContain('if (!activityResumed || destroyed) return;');
    expect(system).toContain('getBridge().executeOnMainThread(() -> handoffWhenResumed(() ->');
    expect(system).toContain('for (Runnable cancel : pendingReleaseHandoffs.values()) cancel.run();');
    expect(read('.github/workflows/android.yml')).toContain('./gradlew testReleaseUnitTest assembleRelease');
  });

  it('uses installed and archive signer flags appropriate to each PackageManager lookup', () => {
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    expect(system).toContain('int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P');
    expect(system).toContain('manager.getPackageInfo(getContext().getPackageName(), flags)');
    expect(system).toContain('int archiveFlags = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P');
    expect(system).toContain('? PackageManager.GET_SIGNING_CERTIFICATES : 0) | PackageManager.GET_SIGNATURES');
    expect(system).toContain('manager.getPackageArchiveInfo(file.getAbsolutePath(), archiveFlags)');
  });

  it('owns native screen recording through a foreground MediaProjection service', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    const activity = read(`${JAVA_DIR}/MainActivity.java`);
    const plugin = read(`${JAVA_DIR}/ReelForgeScreenRecordingPlugin.java`);
    const service = read(`${JAVA_DIR}/ScreenRecordingService.java`);
    expect(activity).toContain('registerPlugin(ReelForgeScreenRecordingPlugin.class)');
    expect(manifest).toContain('android:name=".ScreenRecordingService"');
    expect(manifest).toContain('android:foregroundServiceType="mediaProjection"');
    expect(manifest).toContain('android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION"');
    expect(plugin).toContain('createScreenCaptureIntent()');
    expect(service).toContain('getMediaProjection(');
    expect(service).toContain('ACTION_STOP');
  });

  it('can open only other known ReelForge and Reelly? editions, never itself, for a manual backup', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    const system = read(`${JAVA_DIR}/ReelForgeSystemPlugin.java`);
    for (const known of ['io.github.monicariverawork.reelforge', 'io.github.monicariverawork.reelforge.experimental', 'io.github.ghuumiruma.reelforge', 'io.github.ghuumiruma.reelforge.experimental']) {
      expect(manifest).toContain(`<package android:name="${known}" />`);
      expect(system).toContain(`"${known}",`);
    }
    expect(system).toContain('packageName.equals(getContext().getPackageName())) return null');
    expect(system).toContain('if (known.equals(packageName)) return getContext().getPackageManager().getLaunchIntentForPackage(packageName)');
  });

  it('supports Documents access on Android 10 while retaining the old-storage prompt only on older Android', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    expect(manifest).toContain('android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="29"');
    expect(manifest).toContain('android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="29"');
    expect(manifest).toContain('android:requestLegacyExternalStorage="true"');
  });
});
