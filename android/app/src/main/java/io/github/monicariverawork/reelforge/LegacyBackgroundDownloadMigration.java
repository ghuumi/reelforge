package io.github.monicariverawork.reelforge;

import android.app.DownloadManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Environment;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Removes state owned by the downloader that shipped before it was removed.
 *
 * The preferences themselves are the completion marker: they are cleared only after the
 * DownloadManager jobs have been cancelled and every referenced job directory has been removed.
 */
final class LegacyBackgroundDownloadMigration {
    static final String PREFERENCES = "reelforge_downloads";
    static final String JOBS = "jobs";
    private static final String TAG = "ReelForgeDownloads";
    private static final String JOB_TOKEN_PATTERN = "[A-Za-z0-9_-]{1,80}";

    interface DownloadRemover {
        void remove(long[] ids);
    }

    private LegacyBackgroundDownloadMigration() {}

    static void run(Context context) {
        synchronized (LegacyBackgroundDownloadMigration.class) {
            try {
                migrate(context, ids -> {
                    DownloadManager downloads =
                        (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
                    if (downloads == null) throw new IllegalStateException("DownloadManager is unavailable.");
                    if (ids.length > 0) downloads.remove(ids);
                });
            } catch (Exception error) {
                Log.w(TAG, "Could not migrate legacy background downloads; will retry", error);
            }
        }
    }

    static boolean migrate(Context context, DownloadRemover remover) throws Exception {
        SharedPreferences preferences =
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
        if (preferences.getAll().isEmpty()) return true;
        MigrationPlan plan = readPlan(preferences.getString(JOBS, "[]"));
        if (plan.downloadIds.length > 0) remover.remove(plan.downloadIds);

        if (!plan.jobIds.isEmpty()) {
            File downloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (downloads == null) throw new IllegalStateException("Download storage is unavailable.");
            deleteJobDirectories(downloads, plan.jobIds);
        }

        if (!preferences.edit().clear().commit()) {
            throw new IllegalStateException("Could not clear legacy download preferences.");
        }
        return true;
    }

    private static MigrationPlan readPlan(String raw) throws JSONException {
        JSONArray stored = new JSONArray(raw == null ? "[]" : raw);
        Set<String> jobIds = new LinkedHashSet<>();
        Set<Long> downloadIds = new LinkedHashSet<>();
        for (int i = 0; i < stored.length(); i++) {
            JSONObject job = stored.getJSONObject(i);
            String jobId = job.getString("id");
            requireJobToken(jobId);
            jobIds.add(jobId);

            JSONArray parts = job.optJSONArray("parts");
            if (parts == null) continue;
            for (int partIndex = 0; partIndex < parts.length(); partIndex++) {
                long downloadId = parts.getJSONObject(partIndex).optLong("downloadId", -1);
                if (downloadId >= 0) downloadIds.add(downloadId);
            }
        }

        long[] ids = new long[downloadIds.size()];
        int index = 0;
        for (Long id : downloadIds) ids[index++] = id;
        return new MigrationPlan(new ArrayList<>(jobIds), ids);
    }

    static void deleteJobDirectories(File downloads, List<String> jobIds) throws IOException {
        File ownerRoot = new File(downloads, "ReelForge");
        for (String jobId : jobIds) {
            requireJobToken(jobId);
            deleteOwnedTree(downloads, new File(ownerRoot, jobId));
        }
    }

    static void deleteOwnedTree(File downloads, File ownedRoot) throws IOException {
        File appDownloads = downloads.getCanonicalFile();
        File root = ownedRoot.getCanonicalFile();
        String expectedPrefix = appDownloads.getPath() + File.separator;
        if (!root.getPath().startsWith(expectedPrefix)) {
            throw new IOException("Refusing to remove a path outside app-specific downloads.");
        }
        if (isSymbolicLink(ownedRoot)) {
            if (!ownedRoot.delete()) throw new IOException("Could not remove a legacy download link.");
            return;
        }
        if (!ownedRoot.exists()) return;
        if (!ownedRoot.isDirectory()) throw new IOException("A legacy download root is not a directory.");

        File[] children = ownedRoot.listFiles();
        if (children == null) throw new IOException("Could not inspect a legacy download directory.");
        for (File child : children) deleteOwnedEntry(root, child);
        if (!ownedRoot.delete()) throw new IOException("Could not remove a legacy download directory.");
    }

    private static void deleteOwnedEntry(File canonicalRoot, File entry) throws IOException {
        File absoluteEntry = entry.getAbsoluteFile();
        if (isSymbolicLink(entry)) {
            if (!entry.delete()) throw new IOException("Could not remove a legacy download link.");
            return;
        }
        File canonicalEntry = entry.getCanonicalFile();
        String rootPrefix = canonicalRoot.getPath() + File.separator;
        if (!canonicalEntry.getPath().startsWith(rootPrefix) || absoluteEntry.equals(canonicalRoot)) {
            throw new IOException("Refusing to remove an item outside the legacy download root.");
        }
        if (entry.isDirectory()) {
            File[] children = entry.listFiles();
            if (children == null) throw new IOException("Could not inspect a legacy download directory.");
            for (File child : children) deleteOwnedEntry(canonicalRoot, child);
        }
        if (!entry.delete()) throw new IOException("Could not remove a legacy download item.");
    }

    static boolean isSymbolicLink(File file) throws IOException {
        File parent = file.getParentFile();
        if (parent == null) return false;
        File expected = new File(parent.getCanonicalFile(), file.getName());
        return !expected.getPath().equals(file.getCanonicalPath());
    }

    private static void requireJobToken(String jobId) {
        if (jobId == null || !jobId.matches(JOB_TOKEN_PATTERN)) {
            throw new IllegalArgumentException("Invalid legacy download id.");
        }
    }

    private static final class MigrationPlan {
        final List<String> jobIds;
        final long[] downloadIds;

        MigrationPlan(List<String> jobIds, long[] downloadIds) {
            this.jobIds = jobIds;
            this.downloadIds = downloadIds;
        }
    }
}
