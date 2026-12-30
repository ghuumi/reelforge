package io.github.monicariverawork.reelforge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/**
 * Android-owned MediaProjection recorder. A foreground notification keeps capture alive while other apps are shown.
 */
public final class ScreenRecordingService extends Service {
    static final String ACTION_START = "io.github.monicariverawork.reelforge.screen.START";
    static final String ACTION_STOP = "io.github.monicariverawork.reelforge.screen.STOP";
    static final String EXTRA_RESULT_CODE = "resultCode";
    static final String EXTRA_PROJECTION_DATA = "projectionData";
    private static final String TAG = "ReelforgeScreenRecord";
    private static final String CHANNEL = "screen_recording";
    private static final int NOTIFICATION_ID = 8201;
    private static final int READY_NOTIFICATION_ID = 8202;
    private static final long SCREENSHOT_DELAY_MS = 5_000;
    private static final long SCREENSHOT_TIMEOUT_MS = 5_000;
    private static volatile Listener listener;
    private static volatile boolean running;
    private final Handler main = new Handler(Looper.getMainLooper());
    private MediaProjection projection;
    private VirtualDisplay display;
    private MediaRecorder recorder;
    private ImageReader reader;
    private ScreenshotSave screenshotSave;
    private Runnable screenshotTimeout;
    private boolean screenshot;
    private boolean captured;
    private ScreenRecordingStore.Result pending;
    private boolean finishing;

    interface Listener {
        void onStarted();
        void onComplete(ScreenRecordingStore.Result result);
        void onFailed(String message);
    }

    static void setListener(Listener next) {
        listener = next;
    }

    static void clearListener(Listener current) {
        if (listener == current) listener = null;
    }

    static boolean isRunning() {
        return running;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        if (ACTION_STOP.equals(intent.getAction())) {
            finishRecording(null);
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(intent.getAction())) return START_NOT_STICKY;
        if (running) {
            Listener active = listener;
            if (active != null) active.onStarted();
            return START_NOT_STICKY;
        }
        try {
            pending = ScreenRecordingStore.pending(this);
            screenshot = ScreenRecordingStore.screenshot(this);
            captured = false;
            finishing = false;
            startForegroundCapture();
            int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
            Intent projectionData = projectionData(intent);
            if (resultCode == 0 || projectionData == null) {
                throw new IOException("Screen capture permission was not provided.");
            }
            startProjection(resultCode, projectionData);
        } catch (Exception error) {
            Log.e(TAG, "Could not start screen recording", error);
            finishRecording(readable(error));
        }
        return START_NOT_STICKY;
    }

    private void startProjection(int resultCode, Intent projectionData) throws IOException {
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        if (manager == null) throw new IOException("Screen capture is unavailable on this device.");
        projection = manager.getMediaProjection(resultCode, projectionData);
        if (projection == null) throw new IOException("Screen capture permission was denied.");
        MediaProjection currentProjection = projection;
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                if (projection == currentProjection) finishRecording(null);
            }
        }, new Handler(Looper.getMainLooper()));

        if (screenshot) {
            running = true;
            Listener waiting = listener;
            if (waiting != null) waiting.onStarted();
            main.postDelayed(this::takeScreenshot, SCREENSHOT_DELAY_MS);
            return;
        }
        DisplayMetrics metrics = displayMetrics();
        startRecorder(metrics.widthPixels, metrics.heightPixels, metrics.densityDpi);
    }

    private DisplayMetrics displayMetrics() throws IOException {
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windows = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (windows == null) throw new IOException("Could not measure this screen.");
        windows.getDefaultDisplay().getRealMetrics(metrics);
        return metrics;
    }

    private void takeScreenshot() {
        if (finishing || projection == null) return;
        try {
            DisplayMetrics metrics = displayMetrics();
            int width = metrics.widthPixels;
            int height = metrics.heightPixels;
            reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
            reader.setOnImageAvailableListener(source -> saveScreenshot(source, width, height), main);
            display = projection.createVirtualDisplay(
                "Reelly? screenshot",
                width,
                height,
                metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                reader.getSurface(),
                null,
                null
            );
            if (display == null) throw new IOException("Could not capture this screen.");
            screenshotTimeout = () -> finishRecording("The screenshot could not be taken. Try again.");
            main.postDelayed(screenshotTimeout, SCREENSHOT_TIMEOUT_MS);
        } catch (Exception error) {
            Log.e(TAG, "Could not take a screenshot", error);
            finishRecording("The screenshot could not be taken. Try again.");
        }
    }

    private void saveScreenshot(ImageReader source, int width, int height) {
        if (finishing || source != reader || screenshotSave != null || pending == null) return;
        Image image = null;
        try {
            image = source.acquireLatestImage();
            if (image == null) return;
            source.setOnImageAvailableListener(null, null);
            File target = pending.file;
            ScreenshotSave save = new ScreenshotSave(() -> new FileOutputStream(target));
            Image acquired = image;
            new Thread(() -> processScreenshot(save, source, acquired, width, height), "screenshot-save").start();
            screenshotSave = save;
            reader = null;
            image = null;
            if (screenshotTimeout != null) main.removeCallbacks(screenshotTimeout);
            screenshotTimeout = null;
        } catch (Exception error) {
            if (image != null) image.close();
            Log.e(TAG, "Could not save a screenshot", error);
            finishRecording("The screenshot could not be saved. Try again.");
        }
    }

    private void processScreenshot(ScreenshotSave save, ImageReader source, Image image, int width, int height) {
        Exception failure = null;
        Bitmap picture = null;
        try (Image acquired = image) {
            if (!save.isCancelled()) {
                Image.Plane plane = acquired.getPlanes()[0];
                picture = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                picture.copyPixelsFromBuffer(ScreenshotPixelBuffer.copyRows(
                    plane.getBuffer(), width, height, plane.getRowStride(), plane.getPixelStride()
                ));
                try (OutputStream output = save.open()) {
                    if (output != null && !picture.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                        throw new IOException("The screenshot could not be saved.");
                    }
                }
            }
        } catch (Exception error) {
            failure = error;
        } finally {
            if (picture != null) picture.recycle();
            try {
                source.close();
            } catch (RuntimeException error) {
                if (failure == null) failure = error;
                else failure.addSuppressed(error);
            }
        }
        Exception result = failure;
        main.post(() -> {
            if (finishing || screenshotSave != save) return;
            if (result != null) {
                Log.e(TAG, "Could not save a screenshot", result);
                finishRecording("The screenshot could not be saved. Try again.");
            } else {
                captured = true;
                finishRecording(null);
            }
        });
    }

    private void notifyScreenshotReady() {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) return;
        manager.notify(
            READY_NOTIFICATION_ID,
            new NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Screenshot ready")
                .setContentText("Tap to return to Reelly? and select an area.")
                .setContentIntent(appIntent())
                .setAutoCancel(true)
                .build()
        );
    }

    private void startRecorder(int width, int height, int density) throws IOException {
        double scale = Math.min(1d, 1080d / Math.max(width, height));
        width = even(Math.max(2, (int) Math.round(width * scale)));
        height = even(Math.max(2, (int) Math.round(height * scale)));

        recorder = new MediaRecorder();
        recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE);
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
        recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264);
        recorder.setVideoSize(width, height);
        recorder.setVideoFrameRate(30);
        recorder.setVideoEncodingBitRate(Math.max(2_000_000, Math.min(8_000_000, width * height * 5)));
        recorder.setOutputFile(pending.file.getPath());
        recorder.setOnErrorListener((unused, what, extra) -> {
            Log.e(TAG, "MediaRecorder failed: " + what + "/" + extra);
            finishRecording("The screen recording failed. Try again.");
        });
        recorder.prepare();
        display = projection.createVirtualDisplay(
            "Reelly? screen recording",
            width,
            height,
            density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            recorder.getSurface(),
            null,
            null
        );
        if (display == null) throw new IOException("Could not capture this screen.");
        recorder.start();
        running = true;
        Listener active = listener;
        if (active != null) active.onStarted();
    }

    private void startForegroundCapture() {
        createNotificationChannel();
        Notification notification = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(screenshot ? "Taking a screenshot" : "Recording screen")
            .setContentText(screenshot
                ? "Open what you want to capture. It is taken in 5 seconds."
                : "Return to Reelly? or tap Stop to finish.")
            .setContentIntent(appIntent())
            .setOngoing(true)
            .addAction(
                android.R.drawable.ic_media_pause,
                screenshot ? "Cancel" : "Stop and use",
                stopIntent()
            )
            .build();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private PendingIntent appIntent() {
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
            this,
            0,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private PendingIntent stopIntent() {
        Intent stop = new Intent(this, ScreenRecordingService.class).setAction(ACTION_STOP);
        return PendingIntent.getService(
            this,
            1,
            stop,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL,
            "Screen recording",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Shows while Reelly? records the screen.");
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private void finishRecording(String suppliedFailure) {
        if (finishing) return;
        finishing = true;
        running = false;
        String failure = suppliedFailure;
        if (screenshot && !captured && failure == null) failure = "Screenshot cancelled.";
        try {
            if (recorder != null) {
                try {
                    recorder.stop();
                } catch (RuntimeException error) {
                    if (failure == null) failure = "The screen recording stopped before a video was ready.";
                    Log.w(TAG, "Could not finalize screen recording", error);
                }
            }
        } finally {
            releaseCapture();
        }

        ScreenRecordingStore.Result result = null;
        if (pending != null) {
            try {
                if (failure == null) result = ScreenRecordingStore.complete(this, pending.id);
                else ScreenRecordingStore.fail(this, pending.id);
            } catch (IOException error) {
                failure = readable(error);
                ScreenRecordingStore.fail(this, pending.id);
            }
        } else if (failure == null) {
            failure = "The screen recording could not be opened.";
            ScreenRecordingStore.recoverInterrupted(this);
        }

        Listener active = listener;
        if (result != null && failure == null) {
            if (screenshot) notifyScreenshotReady();
            if (active != null) active.onComplete(result);
        } else {
            String message = failure == null ? "The screen recording failed. Try again." : failure;
            if (active != null) active.onFailed(message);
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void releaseCapture() {
        main.removeCallbacksAndMessages(null);
        screenshotTimeout = null;
        if (screenshotSave != null) {
            screenshotSave.cancel();
            screenshotSave = null;
        }
        if (display != null) {
            try {
                display.release();
            } catch (RuntimeException error) {
                Log.w(TAG, "Could not release recording display", error);
            }
            display = null;
        }
        if (reader != null) {
            reader.close();
            reader = null;
        }
        if (recorder != null) {
            try {
                recorder.reset();
                recorder.release();
            } catch (RuntimeException error) {
                Log.w(TAG, "Could not release screen recorder", error);
            }
            recorder = null;
        }
        if (projection != null) {
            try {
                projection.stop();
            } catch (RuntimeException error) {
                Log.w(TAG, "Could not release screen capture permission", error);
            }
            projection = null;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (!finishing) finishRecording("Screen recording stopped before it could finish.");
        running = false;
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private static Intent projectionData(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent.class);
        }
        return intent.getParcelableExtra(EXTRA_PROJECTION_DATA);
    }

    private static int even(int value) {
        return value % 2 == 0 ? value : value - 1;
    }

    private static String readable(Exception error) {
        String message = error.getMessage();
        return message == null || message.trim().isEmpty()
            ? "Could not start screen recording. Try again."
            : message;
    }
}
