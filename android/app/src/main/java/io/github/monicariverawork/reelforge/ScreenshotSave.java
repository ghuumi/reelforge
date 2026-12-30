package io.github.monicariverawork.reelforge;

import java.io.IOException;
import java.io.OutputStream;

final class ScreenshotSave {
    interface OutputFactory {
        OutputStream open() throws IOException;
    }

    private final OutputFactory outputFactory;
    private boolean cancelled;

    ScreenshotSave(OutputFactory outputFactory) {
        this.outputFactory = outputFactory;
    }

    synchronized boolean isCancelled() {
        return cancelled;
    }

    // Cancellation must wait until opening finishes, so cleanup cannot precede file creation.
    synchronized OutputStream open() throws IOException {
        return cancelled ? null : outputFactory.open();
    }

    synchronized void cancel() {
        cancelled = true;
    }
}
