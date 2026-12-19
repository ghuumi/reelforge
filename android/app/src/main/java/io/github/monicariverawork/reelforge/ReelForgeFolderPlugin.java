package io.github.monicariverawork.reelforge;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.EOFException;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayDeque;

/**
 * Reads a folder the user chooses with Android's folder picker, for recovery copies other packages wrote.
 *
 * On Android 11+ an app can only read the shared Documents files its own install created. A document tree the user
 * grants through the Storage Access Framework has no such restriction. The grant is read-only and not persisted: it
 * lasts while the app runs, which is enough for one recovery.
 */
@CapacitorPlugin(name = "ReelForgeFolder")
public final class ReelForgeFolderPlugin extends Plugin {
    private static final int MAX_RANGE_BYTES = 3 * 1024 * 1024;
    private static final int MAX_DEPTH = 8;
    private static final int MAX_ENTRIES = 20000;
    private static final String EXTERNAL_STORAGE = "com.android.externalstorage.documents";
    private static final String[] COLUMNS = {
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_SIZE,
        DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    };

    private static final class Directory {
        final String id;
        final String path;
        final int depth;

        Directory(String id, String path, int depth) {
            this.id = id;
            this.path = path;
            this.depth = depth;
        }
    }

    /** Opens the folder picker, starting in Documents/ReelForge where the device allows it. */
    @PluginMethod
    public void pick(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent.putExtra(
                DocumentsContract.EXTRA_INITIAL_URI,
                DocumentsContract.buildDocumentUri(EXTERNAL_STORAGE, "primary:Documents/ReelForge")
            );
        }
        try {
            startActivityForResult(call, intent, "folderResult");
        } catch (ActivityNotFoundException error) {
            getBridge().releaseCall(call);
            call.reject("This device has no folder picker.", error);
        }
    }

    @ActivityCallback
    private void folderResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject data = new JSObject();
        Intent intent = result.getData();
        Uri uri = intent == null ? null : intent.getData();
        if (result.getResultCode() == Activity.RESULT_OK && uri != null) data.put("uri", uri.toString());
        call.resolve(data);
    }

    /** Lists the files below a chosen folder, with their paths of display names relative to it. */
    @PluginMethod
    public void list(PluginCall call) {
        String raw = call.getString("uri");
        execute(() -> {
            try {
                Uri tree = treeUri(raw);
                ContentResolver resolver = getContext().getContentResolver();
                JSArray entries = new JSArray();
                ArrayDeque<Directory> pending = new ArrayDeque<>();
                pending.add(new Directory(DocumentsContract.getTreeDocumentId(tree), "", 0));
                int seen = 0;
                while (!pending.isEmpty()) {
                    Directory directory = pending.removeFirst();
                    Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, directory.id);
                    try (Cursor cursor = resolver.query(children, COLUMNS, null, null, null)) {
                        if (cursor == null) {
                            throw new IOException(directory.path.isEmpty() ? "Could not list the chosen folder." : "Could not list " + directory.path + ".");
                        }
                        while (cursor.moveToNext()) {
                            String id = cursor.getString(0);
                            String name = cursor.getString(1);
                            String mime = cursor.getString(2);
                            if (id == null || id.isEmpty() || name == null || name.isEmpty() || name.indexOf('/') >= 0) continue;
                            if (++seen > MAX_ENTRIES) {
                                throw new IllegalStateException(
                                    "The chosen folder holds too many files. Choose the ReelForge folder inside Documents instead."
                                );
                            }
                            String path = directory.path.isEmpty() ? name : directory.path + "/" + name;
                            if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                                if (directory.depth + 1 < MAX_DEPTH) pending.addLast(new Directory(id, path, directory.depth + 1));
                                continue;
                            }
                            JSObject entry = new JSObject();
                            entry.put("path", path);
                            entry.put("id", id);
                            entry.put("size", cursor.isNull(3) ? -1L : cursor.getLong(3));
                            entry.put("mtime", cursor.isNull(4) ? 0L : cursor.getLong(4));
                            entries.put(entry);
                        }
                    }
                }
                JSObject result = new JSObject();
                result.put("entries", entries);
                call.resolve(result);
            } catch (Exception error) {
                call.reject(readable(error, "Could not list the chosen folder."), error);
            }
        });
    }

    /** Reads exactly `length` bytes at `offset` of one file below a chosen folder. */
    @PluginMethod
    public void readRange(PluginCall call) {
        String raw = call.getString("uri");
        String id = call.getString("id");
        Object rawOffset = call.getData().opt("offset");
        Integer length = call.getInt("length");
        execute(() -> {
            try {
                if (id == null || id.isEmpty() || !(rawOffset instanceof Number) || length == null) {
                    throw new IllegalArgumentException("A folder, file, offset and length are required.");
                }
                long offset = ((Number) rawOffset).longValue();
                if (offset < 0 || length < 0 || length > MAX_RANGE_BYTES) {
                    throw new IllegalArgumentException("The requested file range is invalid.");
                }
                // A document URI built on the tree is only readable through the grant when the provider confirms the
                // document lies below the chosen folder.
                Uri document = DocumentsContract.buildDocumentUriUsingTree(treeUri(raw), id);
                byte[] bytes = new byte[length];
                try (InputStream input = getContext().getContentResolver().openInputStream(document)) {
                    if (input == null) throw new FileNotFoundException("The file is no longer available.");
                    long remaining = offset;
                    while (remaining > 0) {
                        long skipped = input.skip(remaining);
                        if (skipped > 0) {
                            remaining -= skipped;
                        } else {
                            if (input.read() < 0) throw new EOFException("The file ended before the requested range.");
                            remaining--;
                        }
                    }
                    int filled = 0;
                    while (filled < length) {
                        int read = input.read(bytes, filled, length - filled);
                        if (read < 0) throw new EOFException("The file ended before the requested range.");
                        filled += read;
                    }
                }
                JSObject result = new JSObject();
                result.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                call.resolve(result);
            } catch (Exception error) {
                call.reject(readable(error, "Could not read a file in the chosen folder."), error);
            }
        });
    }

    private static Uri treeUri(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 4096) throw new IllegalArgumentException("Choose a folder first.");
        Uri uri = Uri.parse(raw);
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || !DocumentsContract.isTreeUri(uri)) {
            throw new IllegalArgumentException("The chosen folder is not available.");
        }
        return uri;
    }

    private static String readable(Exception error, String fallback) {
        if (error instanceof SecurityException) return "Access to the chosen folder has ended. Choose the folder again.";
        String message = error.getMessage();
        return message == null || message.trim().isEmpty() ? fallback : message;
    }
}
