package io.github.monicariverawork.reelforge;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.UUID;

/** Owns the single private native recording that is waiting to be consumed by AssetAndy. */
final class ScreenRecordingStore {
    private static final String TAG = "ReelforgeScreenRecord";
    static final String MIME = "video/mp4";
    static final String NAME = "Screen recording.mp4";
    static final String SCREENSHOT_MIME = "image/png";
    static final String SCREENSHOT_NAME = "Screenshot.png";
    private static final String PREFS = "reelforge_screen_recording";
    private static final String ACTIVE = "active";
    private static final String COMPLETE = "complete";
    private static final String ID = "id";
    private static final String SCREENSHOT = "screenshot";

    static final class Result {
        final String id;
        final String name;
        final String mime;
        final long size;
        final File file;

        Result(String id, String name, String mime, long size, File file) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.size = size;
            this.file = file;
        }
    }

    static synchronized Result begin(Context context, boolean screenshot) throws IOException {
        if (completed(context) != null) {
            throw new IOException("A screen recording is still waiting to be opened.");
        }
        if (active(context)) {
            throw new IllegalStateException("A screen recording is already running.");
        }
        String id = UUID.randomUUID().toString();
        if (!preferences(context).edit()
            .putBoolean(ACTIVE, true)
            .putBoolean(COMPLETE, false)
            .putBoolean(SCREENSHOT, screenshot)
            .putString(ID, id)
            .commit()) {
            throw new IOException("Could not reserve private storage for the screen recording.");
        }
        return result(context, id, 0, file(context, id));
    }

    static synchronized Result complete(Context context, String id) throws IOException {
        if (!id.equals(preferences(context).getString(ID, "")) || !active(context)) {
            throw new IOException("The active screen recording changed.");
        }
        File file = file(context, id);
        if (!file.isFile() || file.length() <= 0) {
            fail(context, id);
            throw new IOException("The screen recording was empty.");
        }
        if (!preferences(context).edit()
            .putBoolean(ACTIVE, false)
            .putBoolean(COMPLETE, true)
            .commit()) {
            throw new IOException("Could not save the completed screen recording.");
        }
        return result(context, id, file.length(), file);
    }

    static synchronized boolean active(Context context) {
        return preferences(context).getBoolean(ACTIVE, false);
    }

    static synchronized boolean screenshot(Context context) {
        return preferences(context).getBoolean(SCREENSHOT, false);
    }

    private static Result result(Context context, String id, long size, File file) {
        boolean screenshot = screenshot(context);
        return new Result(id, screenshot ? SCREENSHOT_NAME : NAME, screenshot ? SCREENSHOT_MIME : MIME, size, file);
    }

    static synchronized Result pending(Context context) throws IOException {
        SharedPreferences prefs = preferences(context);
        if (!prefs.getBoolean(ACTIVE, false)) throw new IOException("No screen recording is active.");
        String id = prefs.getString(ID, "");
        File file = file(context, id);
        return result(context, id, file.length(), file);
    }

    static synchronized Result completed(Context context) {
        SharedPreferences prefs = preferences(context);
        if (!prefs.getBoolean(COMPLETE, false)) return null;
        String id = prefs.getString(ID, "");
        try {
            File file = file(context, id);
            if (file.isFile() && file.length() > 0) {
                return result(context, id, file.length(), file);
            }
        } catch (IOException error) {
            Log.w(TAG, "Discarding a stale screen recording entry", error);
        }
        prefs.edit().clear().commit();
        return null;
    }

    static synchronized Result readable(Context context, String id) throws IOException {
        Result result = completed(context);
        if (result == null || !result.id.equals(id) || !result.file.isFile()) {
            throw new FileNotFoundException("The screen recording is no longer available.");
        }
        return result;
    }

    static synchronized void fail(Context context, String id) {
        if (!id.isEmpty() && id.equals(preferences(context).getString(ID, ""))) {
            try {
                delete(file(context, id));
            } catch (IOException error) {
                Log.w(TAG, "Could not remove an interrupted screen recording", error);
            }
        }
        preferences(context).edit().clear().commit();
    }

    static synchronized void recoverInterrupted(Context context) {
        if (!active(context)) return;
        String id = preferences(context).getString(ID, "");
        fail(context, id);
    }

    static synchronized void discard(Context context, String id) throws IOException {
        Result result = readable(context, id);
        if (result.file.exists() && !result.file.delete()) {
            throw new IOException("Could not remove the private screen recording copy.");
        }
        preferences(context).edit().clear().commit();
    }

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static File root(Context context) throws IOException {
        File root = new File(context.getCacheDir(), "screen-recordings");
        if (!root.exists() && !root.mkdirs()) throw new IOException("Could not create screen recording storage.");
        return root.getCanonicalFile();
    }

    private static File file(Context context, String id) throws IOException {
        if (!id.matches("[0-9a-f-]{36}")) throw new FileNotFoundException("The screen recording id is invalid.");
        File root = root(context);
        File target = new File(root, id + (screenshot(context) ? ".png" : ".mp4")).getCanonicalFile();
        if (!target.getPath().startsWith(root.getPath() + File.separator)) {
            throw new SecurityException("The screen recording path is outside private storage.");
        }
        return target;
    }

    private static void delete(File file) {
        if (file.exists() && !file.delete()) {
            Log.w(TAG, "Could not delete screen recording " + file.getName());
            file.deleteOnExit();
        }
    }
}
