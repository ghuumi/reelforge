package io.github.monicariverawork.reelforge;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.app.Activity;
import android.content.pm.SigningInfo;
import android.content.pm.Signature;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.ActivityCallback;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.LinkedHashMap;
import java.util.Map;

@CapacitorPlugin(name = "ReelForgeSystem")
public final class ReelForgeSystemPlugin extends Plugin {
    private static final String RELEASE_URL = "https://github.com/ghuumi/reelforge/releases/download/android-latest/ReelForge.apk";
    private static final String STABLE_PACKAGE = "io.github.monicariverawork.reelforge";
    private static final long MAX_RELEASE_SIZE = 1024L * 1024 * 1024;
    private static final long MAX_SAFE_INTEGER = 9007199254740991L;
    private static final long MIN_RELEASE_DEADLINE_MS = 10 * 60_000L;
    private static final long ASSUMED_BYTES_PER_SECOND = 1024L * 1024 / 8;
    private static final int RELEASE_INACTIVITY_TIMEOUT_MS = 60_000;
    private final ExecutorService releaseWorker = Executors.newSingleThreadExecutor();
    private final Map<Runnable, Runnable> pendingReleaseHandoffs = new LinkedHashMap<>();
    private boolean activityResumed;
    private boolean destroyed;

    @Override
    protected void handleOnResume() {
        activityResumed = true;
        getBridge().executeOnMainThread(this::resumeReleaseHandoffs);
    }

    @Override
    protected void handleOnPause() {
        activityResumed = false;
    }

    void handoffWhenResumed(Runnable launch, Runnable cancel) {
        if (destroyed) {
            cancel.run();
        } else if (activityResumed) {
            launch.run();
        } else {
            pendingReleaseHandoffs.put(launch, cancel);
        }
    }

    void resumeReleaseHandoffs() {
        if (!activityResumed || destroyed) return;
        Map<Runnable, Runnable> ready = new LinkedHashMap<>(pendingReleaseHandoffs);
        pendingReleaseHandoffs.clear();
        for (Runnable launch : ready.keySet()) launch.run();
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        activityResumed = false;
        for (Runnable cancel : pendingReleaseHandoffs.values()) cancel.run();
        pendingReleaseHandoffs.clear();
        releaseWorker.shutdownNow();
    }
    /** Every package ReelForge and Reelly? have shipped under: Stable, Experimental and the short-lived public aliases. */
    private static final String[] KNOWN_PACKAGES = {
        "io.github.monicariverawork.reelforge",
        "io.github.monicariverawork.reelforge.experimental",
        "io.github.ghuumiruma.reelforge",
        "io.github.ghuumiruma.reelforge.experimental",
    };

    /** Another known edition, never this one, so the user can open it and make a backup there. */
    private Intent otherLaunch(String packageName) {
        if (packageName == null || packageName.equals(getContext().getPackageName())) return null;
        for (String known : KNOWN_PACKAGES) {
            if (known.equals(packageName)) return getContext().getPackageManager().getLaunchIntentForPackage(packageName);
        }
        return null;
    }

    private static String hex(byte[] bytes) {
        char[] digits = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int value = bytes[i] & 0xff;
            out[i * 2] = digits[value >>> 4];
            out[i * 2 + 1] = digits[value & 0xf];
        }
        return new String(out);
    }

    @SuppressWarnings("deprecation")
    private static String signingCertificateSha256(PackageInfo info)
        throws NoSuchAlgorithmException {
        byte[] certificate;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signing = info.signingInfo;
            if (signing == null) throw new NoSuchAlgorithmException("Missing Android signing information.");
            if (signing.hasMultipleSigners()) throw new NoSuchAlgorithmException("Android has multiple APK signing certificates.");
            Signature[] signers = signing.getApkContentsSigners();
            if (signers == null || signers.length != 1) throw new NoSuchAlgorithmException("Android must have exactly one APK signing certificate.");
            certificate = signers[0].toByteArray();
        } else {
            if (info.signatures == null || info.signatures.length != 1) throw new NoSuchAlgorithmException("Android must have exactly one APK signing certificate.");
            certificate = info.signatures[0].toByteArray();
        }
        return hex(MessageDigest.getInstance("SHA-256").digest(certificate));
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            PackageManager manager = getContext().getPackageManager();
            String packageName = getContext().getPackageName();
            int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;
            PackageInfo info = manager.getPackageInfo(packageName, flags);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            JSObject data = new JSObject();
            data.put("packageName", packageName);
            data.put("versionCode", versionCode);
            data.put("versionName", info.versionName == null ? "" : info.versionName);
            data.put("certSha256", signingCertificateSha256(info));
            call.resolve(data);
        } catch (PackageManager.NameNotFoundException error) {
            call.reject("Could not read the installed Reelly? version.", error);
        } catch (NoSuchAlgorithmException error) {
            call.reject("Could not read the installed Reelly? signing certificate.", error);
        }
    }

    @PluginMethod
    public void otherInstalls(PluginCall call) {
        try {
            PackageManager manager = getContext().getPackageManager();
            JSArray installs = new JSArray();
            for (String known : KNOWN_PACKAGES) {
                if (otherLaunch(known) == null) continue;
                String label = known;
                try {
                    label = manager.getApplicationLabel(manager.getApplicationInfo(known, 0)).toString();
                } catch (PackageManager.NameNotFoundException ignored) {
                    // Removed between the two checks; the package name still identifies it.
                }
                JSObject install = new JSObject();
                install.put("package", known);
                install.put("label", label);
                installs.put(install);
            }
            JSObject data = new JSObject();
            data.put("installs", installs);
            call.resolve(data);
        } catch (SecurityException error) {
            call.reject("Could not check for other ReelForge or Reelly? apps.", error);
        }
    }

    @PluginMethod
    public void openInstall(PluginCall call) {
        try {
            Intent intent = otherLaunch(call.getString("package"));
            JSObject data = new JSObject();
            data.put("opened", intent != null);
            if (intent != null) getActivity().startActivity(intent);
            call.resolve(data);
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open that app.", error);
        }
    }

    @PluginMethod
    public void browseAssets(PluginCall call) {
        startActivityForResult(call, new Intent(getActivity(), AssetBrowserActivity.class), "browserResult");
    }

    @ActivityCallback
    private void browserResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject data = new JSObject();
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            data.put("url", result.getData().getStringExtra("url"));
        }
        call.resolve(data);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", getContext().getPackageName(), null));
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open Android app settings.", error);
        }
    }

    @PluginMethod
    public void openRelease(PluginCall call) {
        String value = call.getString("url");
        Uri uri = value == null ? Uri.EMPTY : Uri.parse(value);
        String path = uri.getPath();
        if (
            !"https".equals(uri.getScheme()) ||
            !"github.com".equals(uri.getHost()) ||
            uri.getPort() != -1 ||
            uri.getUserInfo() != null ||
            uri.getQuery() != null ||
            uri.getFragment() != null ||
            path == null ||
            !"/ghuumi/reelforge/releases/tag/android-latest".equals(path)
        ) {
            call.reject("That URL is not a Reelly? release.");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
            call.resolve();
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open the Reelly? release.", error);
        }
    }

    private static final class ReleaseValidationException extends Exception {
        ReleaseValidationException(String message) { super(message); }
    }

    private static long releaseInteger(PluginCall call, String key, long maximum)
        throws ReleaseValidationException {
        Object raw = call.getData().opt(key);
        if (!(raw instanceof Number)) throw new ReleaseValidationException("Invalid release " + key + ".");
        double value = ((Number) raw).doubleValue();
        if (!Double.isFinite(value) || value < 1 || value > maximum || value != Math.floor(value)) {
            throw new ReleaseValidationException("Invalid release " + key + ".");
        }
        return (long) value;
    }

    private static String releaseHash(PluginCall call, String key) throws ReleaseValidationException {
        Object raw = call.getData().opt(key);
        if (!(raw instanceof String) || !((String) raw).matches("(?i)[0-9a-f]{64}")) {
            throw new ReleaseValidationException("Invalid release " + key + ".");
        }
        return ((String) raw).toLowerCase(java.util.Locale.ROOT);
    }

    private static boolean allowedAssetUrl(URL url) {
        String host = url.getHost();
        return "https".equals(url.getProtocol()) && url.getUserInfo() == null &&
            (url.getPort() == -1 || url.getPort() == 443) && url.getRef() == null &&
            ("release-assets.githubusercontent.com".equalsIgnoreCase(host) ||
             "objects.githubusercontent.com".equalsIgnoreCase(host) ||
             "github-releases.githubusercontent.com".equalsIgnoreCase(host));
    }

    private static int remainingReleaseTime(long deadline) throws IOException {
        if (Thread.currentThread().isInterrupted()) throw new IOException("Release download cancelled.");
        long remaining = deadline - SystemClock.elapsedRealtime();
        if (remaining <= 0) throw new IOException("Release download timed out.");
        return (int) Math.min(remaining, Integer.MAX_VALUE);
    }

    static long releaseDeadlineDurationMs(long expectedSize) {
        long transferTime = (expectedSize * 1000L + ASSUMED_BYTES_PER_SECOND - 1) / ASSUMED_BYTES_PER_SECOND;
        return Math.max(MIN_RELEASE_DEADLINE_MS, transferTime + 5 * 60_000L);
    }

    private static void downloadRelease(File file, long expectedSize, String expectedHash)
        throws IOException, NoSuchAlgorithmException, ReleaseValidationException {
        URL url = new URL(RELEASE_URL);
        long deadline = SystemClock.elapsedRealtime() + releaseDeadlineDurationMs(expectedSize);
        ScheduledExecutorService watchdog = Executors.newSingleThreadScheduledExecutor();
        try {
            for (int redirects = 0; redirects <= 5; redirects++) {
                int remaining = remainingReleaseTime(deadline);
                HttpURLConnection connection = (HttpURLConnection) url.openConnection();
                ScheduledFuture<?> timeout = watchdog.schedule(connection::disconnect, remaining, TimeUnit.MILLISECONDS);
                try {
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(Math.min(20_000, remaining));
                    connection.setReadTimeout(Math.min(RELEASE_INACTIVITY_TIMEOUT_MS, remaining));
                    connection.setRequestProperty("Accept-Encoding", "identity");
                    int status = connection.getResponseCode();
                    remainingReleaseTime(deadline);
                    if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                        String location = connection.getHeaderField("Location");
                        if (location == null || redirects == 5) throw new ReleaseValidationException("Invalid release redirect.");
                        URL next = new URL(url, location);
                        if (!allowedAssetUrl(next)) throw new ReleaseValidationException("Untrusted release redirect.");
                        url = next;
                        continue;
                    }
                    if (status != HttpURLConnection.HTTP_OK) throw new IOException("Release download returned HTTP " + status + ".");
                    long contentLength = connection.getContentLengthLong();
                    if (contentLength >= 0 && contentLength != expectedSize) {
                        throw new ReleaseValidationException("Release size does not match metadata.");
                    }
                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    long total = 0;
                    try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(file)) {
                        byte[] buffer = new byte[32 * 1024];
                        int count;
                        while (true) {
                            remainingReleaseTime(deadline);
                            count = input.read(buffer);
                            remainingReleaseTime(deadline);
                            if (count == -1) break;
                            total += count;
                            if (total > expectedSize) throw new ReleaseValidationException("Release exceeds its expected size.");
                            digest.update(buffer, 0, count);
                            output.write(buffer, 0, count);
                        }
                    }
                    if (total < expectedSize) {
                        // With no declared length the server ended the body itself (a dropped connection throws), so the metadata is stale.
                        if (contentLength < 0) throw new ReleaseValidationException("Release size does not match metadata.");
                        throw new IOException("Release download ended before all bytes arrived.");
                    }
                    if (!hex(digest.digest()).equals(expectedHash)) {
                        throw new ReleaseValidationException("Release bytes do not match metadata.");
                    }
                    return;
                } finally {
                    timeout.cancel(false);
                    connection.disconnect();
                }
            }
            throw new ReleaseValidationException("Too many release redirects.");
        } finally {
            watchdog.shutdownNow();
        }
    }

    private static void verifyReleaseBytes(File file, long expectedSize, String expectedHash)
        throws IOException, NoSuchAlgorithmException, ReleaseValidationException {
        if (file.length() != expectedSize) throw new ReleaseValidationException("Cached release size does not match.");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        long total = 0;
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                total += count;
                if (total > expectedSize) throw new ReleaseValidationException("Cached release exceeds its expected size.");
                digest.update(buffer, 0, count);
            }
        }
        if (total != expectedSize || !hex(digest.digest()).equals(expectedHash)) {
            throw new ReleaseValidationException("Cached release bytes do not match.");
        }
    }

    private void cleanOldReleaseFiles(String currentHash) {
        File[] files = getContext().getCacheDir().listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 24 * 60 * 60_000L;
        for (File file : files) {
            long modified = file.lastModified();
            String name = file.getName();
            boolean pending = name.startsWith("release-pending-") && name.endsWith(".apk");
            boolean verified = name.matches("verified-release-[0-9a-f]{64}\\.apk") &&
                !name.equals("verified-release-" + currentHash + ".apk");
            if (file.isFile() && (pending || verified) && modified > 0 && modified < cutoff) file.delete();
        }
    }

    @SuppressWarnings("deprecation")
    private void verifyRelease(File file, long expectedVersion, String expectedCertificate)
        throws PackageManager.NameNotFoundException, NoSuchAlgorithmException, ReleaseValidationException {
        PackageManager manager = getContext().getPackageManager();
        if (!STABLE_PACKAGE.equals(getContext().getPackageName())) {
            throw new ReleaseValidationException("Only the Stable package can install this release.");
        }
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = manager.getPackageInfo(getContext().getPackageName(), flags);
        // Android 9 and 10 archive parsing also needs the legacy flag to collect certificates.
        int archiveFlags = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? PackageManager.GET_SIGNING_CERTIFICATES : 0) | PackageManager.GET_SIGNATURES;
        PackageInfo archive = manager.getPackageArchiveInfo(file.getAbsolutePath(), archiveFlags);
        if (archive == null || !getContext().getPackageName().equals(archive.packageName)) {
            throw new ReleaseValidationException("Release package does not match the installed app.");
        }
        long version = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? archive.getLongVersionCode() : archive.versionCode;
        if (version != expectedVersion ||
            !expectedCertificate.equals(signingCertificateSha256(installed)) ||
            !expectedCertificate.equals(signingCertificateSha256(archive))) {
            throw new ReleaseValidationException("Release version or signer does not match.");
        }
    }

    @PluginMethod
    public void installRelease(PluginCall call) {
        releaseWorker.execute(() -> {
            File pending = null;
            try {
                String hash = releaseHash(call, "sha256");
                String certificate = releaseHash(call, "certSha256");
                long size = releaseInteger(call, "size", MAX_RELEASE_SIZE);
                long version = releaseInteger(call, "versionCode", MAX_SAFE_INTEGER);
                if (!STABLE_PACKAGE.equals(getContext().getPackageName())) {
                    throw new ReleaseValidationException("Only the Stable package can install this release.");
                }
                cleanOldReleaseFiles(hash);
                File file = new File(getContext().getCacheDir(), "verified-release-" + hash + ".apk");
                if (file.exists()) {
                    try {
                        verifyReleaseBytes(file, size, hash);
                    } catch (ReleaseValidationException error) {
                        if (!file.delete()) throw new IOException("Could not remove corrupt cached release.", error);
                    }
                }
                if (!file.exists()) {
                    pending = File.createTempFile("release-pending-", ".apk", getContext().getCacheDir());
                    downloadRelease(pending, size, hash);
                    verifyRelease(pending, version, certificate);
                    if (file.exists() || !pending.renameTo(file)) throw new IOException("Could not publish verified release.");
                    pending = null;
                }
                verifyRelease(file, version, certificate);
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                if (!file.setLastModified(System.currentTimeMillis())) throw new IOException("Could not retain verified release.");
                getBridge().executeOnMainThread(() -> handoffWhenResumed(() -> {
                    try {
                        if (getActivity() == null || getActivity().isFinishing()) {
                            call.reject("The app closed before the Android installer opened.", "RELEASE_INSTALL_FAILED");
                            return;
                        }
                        Intent intent = new Intent(Intent.ACTION_VIEW);
                        intent.setDataAndType(uri, "application/vnd.android.package-archive");
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        getActivity().startActivity(intent);
                        file.setLastModified(System.currentTimeMillis());
                        call.resolve();
                    } catch (android.content.ActivityNotFoundException | SecurityException error) {
                        call.reject("Could not open the Android installer.", "RELEASE_INSTALL_FAILED", error);
                    }
                }, () -> call.reject("The app closed before the Android installer opened.", "RELEASE_INSTALL_FAILED")));
            } catch (ReleaseValidationException | NoSuchAlgorithmException | PackageManager.NameNotFoundException error) {
                call.reject("The downloaded release could not be verified.", "RELEASE_VALIDATION_FAILED", error);
            } catch (IOException error) {
                call.reject("Could not download the release.", "RELEASE_NETWORK", error);
            } catch (RuntimeException error) {
                call.reject("Could not prepare the Android installer.", "RELEASE_INSTALL_FAILED", error);
            } finally {
                if (pending != null) pending.delete();
            }
        });
    }

    @PluginMethod
    public void background(PluginCall call) {
        if (getActivity().moveTaskToBack(true)) call.resolve();
        else call.reject("Could not move Reelly? to the background.");
    }
}
