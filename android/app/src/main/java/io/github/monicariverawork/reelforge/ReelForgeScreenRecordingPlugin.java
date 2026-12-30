package io.github.monicariverawork.reelforge;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.RandomAccessFile;

/** Capacitor bridge for Android's one-time MediaProjection screen recording flow. */
@CapacitorPlugin(
    name = "ReelForgeScreenRecording",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public final class ReelForgeScreenRecordingPlugin extends Plugin implements ScreenRecordingService.Listener {
    private static final int MAX_RANGE_BYTES = 256 * 1024;
    private PluginCall pendingStart;

    @Override
    public void load() {
        ScreenRecordingService.setListener(this);
    }

    @Override
    protected void handleOnDestroy() {
        ScreenRecordingService.clearListener(this);
        if (pendingStart != null) pendingStart.reject("Screen recording was interrupted.");
        pendingStart = null;
    }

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
        if (ScreenRecordingService.isRunning() || ScreenRecordingStore.active(getContext())) {
            call.reject("A screen recording is already running.");
            return;
        }
        if (ScreenRecordingStore.completed(getContext()) != null) {
            call.reject("A completed screen recording is still waiting to be opened.");
            return;
        }
        MediaProjectionManager manager =
            (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (manager == null) {
            call.reject("Screen recording is not available on this device.");
            return;
        }
        startActivityForResult(call, manager.createScreenCaptureIntent(), "projectionResult");
    }

    @ActivityCallback
    private void projectionResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Screen recording was cancelled.");
            return;
        }
        pendingStart = call;
        try {
            ScreenRecordingStore.begin(getContext(), call.getBoolean("screenshot", false));
            Intent capture = new Intent(getContext(), ScreenRecordingService.class)
                .setAction(ScreenRecordingService.ACTION_START)
                .putExtra(ScreenRecordingService.EXTRA_RESULT_CODE, result.getResultCode())
                .putExtra(ScreenRecordingService.EXTRA_PROJECTION_DATA, result.getData());
            ContextCompat.startForegroundService(getContext(), capture);
        } catch (Exception error) {
            ScreenRecordingStore.recoverInterrupted(getContext());
            pendingStart = null;
            call.reject(readable(error), error);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (!ScreenRecordingService.isRunning() || !ScreenRecordingStore.active(getContext())) {
            call.reject("No screen recording is running.");
            return;
        }
        try {
            Intent stop = new Intent(getContext(), ScreenRecordingService.class)
                .setAction(ScreenRecordingService.ACTION_STOP);
            getContext().startService(stop);
            call.resolve();
        } catch (Exception error) {
            call.reject(readable(error), error);
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        if (ScreenRecordingStore.active(getContext()) && !ScreenRecordingService.isRunning()) {
            ScreenRecordingStore.recoverInterrupted(getContext());
        }
        JSObject result = new JSObject();
        result.put("recording", ScreenRecordingService.isRunning());
        result.put("screenshot", ScreenRecordingService.isRunning() && ScreenRecordingStore.screenshot(getContext()));
        ScreenRecordingStore.Result completed = ScreenRecordingStore.completed(getContext());
        if (completed != null) result.put("result", result(completed));
        call.resolve(result);
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        String id = call.getString("id");
        Object rawOffset = call.getData().opt("offset");
        Integer length = call.getInt("length");
        execute(() -> {
            try {
                if (id == null || id.isEmpty() || !(rawOffset instanceof Number) || length == null) {
                    throw new IllegalArgumentException("A recording id, offset and length are required.");
                }
                long offset = ((Number) rawOffset).longValue();
                if (offset < 0 || length < 0 || length > MAX_RANGE_BYTES) {
                    throw new IllegalArgumentException("The requested screen recording range is invalid.");
                }
                ScreenRecordingStore.Result result = ScreenRecordingStore.readable(getContext(), id);
                if (offset > result.size || length > result.size - offset) {
                    throw new IOException("The requested screen recording range is past the end of the file.");
                }
                byte[] bytes = new byte[length];
                try (RandomAccessFile input = new RandomAccessFile(result.file, "r")) {
                    input.seek(offset);
                    int read = 0;
                    while (read < length) {
                        int part = input.read(bytes, read, length - read);
                        if (part <= 0) throw new FileNotFoundException("The screen recording ended early.");
                        read += part;
                    }
                }
                JSObject data = new JSObject();
                data.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                data.put("size", result.size);
                data.put("mime", result.mime);
                data.put("done", offset + length >= result.size);
                call.resolve(data);
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @PluginMethod
    public void discard(PluginCall call) {
        String id = call.getString("id");
        execute(() -> {
            try {
                if (id == null || id.isEmpty()) throw new IllegalArgumentException("A recording id is required.");
                ScreenRecordingStore.discard(getContext(), id);
                call.resolve();
            } catch (Exception error) {
                call.reject(readable(error), error);
            }
        });
    }

    @Override
    public void onStarted() {
        PluginCall call = pendingStart;
        pendingStart = null;
        if (call != null) call.resolve();
    }

    @Override
    public void onComplete(ScreenRecordingStore.Result recording) {
        JSObject event = new JSObject();
        event.put("result", result(recording));
        notifyListeners("complete", event);
    }

    @Override
    public void onFailed(String message) {
        if (pendingStart != null) {
            PluginCall call = pendingStart;
            pendingStart = null;
            call.reject(message);
            return;
        }
        JSObject event = new JSObject();
        event.put("message", message);
        notifyListeners("failed", event);
    }

    private static JSObject result(ScreenRecordingStore.Result recording) {
        JSObject result = new JSObject();
        result.put("id", recording.id);
        result.put("name", recording.name);
        result.put("mime", recording.mime);
        result.put("size", recording.size);
        return result;
    }

    private static String readable(Exception error) {
        String message = error.getMessage();
        return message == null || message.trim().isEmpty()
            ? "Could not access the screen recording."
            : message;
    }
}
