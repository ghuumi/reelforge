package io.github.monicariverawork.reelforge;

import android.app.DownloadManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Environment;
import android.util.Log;
import java.io.File;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Removes what the retired background downloader left behind after an in-place app update: its
 * DownloadManager jobs, their files under Downloads/ReelForge/&lt;id&gt; and its preferences.
 *
 * The preferences are cleared only once every job is gone, so a failure is retried on the next launch.
 */
final class LegacyDownloadCleanup {
    private static final String TAG = "ReelForgeCleanup";
    private static final String PREFS = "reelforge_downloads";
    private static final String JOBS = "jobs";

    private LegacyDownloadCleanup() {}

    static synchronized void run(Context context) {
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String raw = prefs.getString(JOBS, null);
            if (raw == null) return;
            JSONArray jobs = new JSONArray(raw);
            boolean clean = true;
            for (int i = 0; i < jobs.length(); i++) clean &= remove(context, jobs.getJSONObject(i));
            if (clean) prefs.edit().clear().apply();
        } catch (Exception error) {
            Log.w(TAG, "Could not clean up old downloads", error);
        }
    }

    private static boolean remove(Context context, JSONObject job) {
        try {
            JSONArray parts = job.optJSONArray("parts");
            if (parts != null) for (int i = 0; i < parts.length(); i++) {
                long downloadId = parts.getJSONObject(i).optLong("downloadId", -1);
                if (downloadId < 0) continue;
                DownloadManager manager = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
                if (manager == null) return false;
                manager.remove(downloadId);
            }
            String id = job.getString("id");
            // The downloader only created directories with these names; never follow any other path.
            if (!id.matches("[A-Za-z0-9_-]{1,80}")) return true;
            File downloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (downloads == null) return false;
            File root = new File(downloads, "ReelForge");
            boolean deleted = deleteTree(new File(root, id));
            root.delete(); // Succeeds only once the folder is empty.
            return deleted;
        } catch (Exception error) {
            Log.w(TAG, "Could not remove an old download", error);
            return false;
        }
    }

    private static boolean deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        return file.delete() || !file.exists();
    }
}
