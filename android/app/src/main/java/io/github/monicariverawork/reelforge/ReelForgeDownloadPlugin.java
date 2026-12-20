package io.github.monicariverawork.reelforge;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONArray;

/**
 * Capacitor bridge for system-owned background downloads.
 */
@CapacitorPlugin(
    name = "ReelForgeDownload",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public final class ReelForgeDownloadPlugin extends Plugin {
    @PluginMethod
    public void requestNotifications(PluginCall call) {
        if (
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionResult");
    }

    @PermissionCallback
    private void notificationPermissionResult(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void start(PluginCall call) {
        String id = call.getString("id");
        String title = call.getString("title");
        String label = call.getString("label");
        JSArray suppliedParts = call.getArray("parts");
        JSObject metadata = call.getObject("metadata");
        execute(() -> {
            try {
                JSONArray parts = new JSONArray(suppliedParts == null ? "[]" : suppliedParts.toString());
                call.resolve(JSObject.fromJSONObject(BackgroundDownloadTasks.start(getContext(), id, title, label, parts, metadata)));
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @PluginMethod
    public void list(PluginCall call) {
        execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("jobs", BackgroundDownloadTasks.list(getContext()));
                call.resolve(result);
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String id = call.getString("id", "");
        execute(() -> {
            try {
                BackgroundDownloadTasks.cancel(getContext(), id);
                call.resolve();
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @PluginMethod
    public void discard(PluginCall call) {
        String id = call.getString("id", "");
        execute(() -> {
            try {
                BackgroundDownloadTasks.discard(getContext(), id);
                call.resolve();
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        String id = call.getString("id", "");
        String key = call.getString("key", "");
        // org.json parses integers below 2 GiB as Integer, which PluginCall#getLong would silently replace with 0.
        Object rawOffset = call.getData().opt("offset");
        Integer length = call.getInt("length", 256 * 1024);
        execute(() -> {
            try {
                if (!(rawOffset instanceof Number)) throw new IllegalArgumentException("A download offset is required.");
                call.resolve(
                    JSObject.fromJSONObject(BackgroundDownloadTasks.readChunk(
                        getContext(),
                        id,
                        key,
                        ((Number) rawOffset).longValue(),
                        length == null ? 256 * 1024 : length
                    ))
                );
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    private static String readable(Throwable error) {
        String message = error.getMessage();
        return message == null || message.trim().isEmpty() ? "The background download failed." : message;
    }
}
