package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class ScreenshotSaveTest {
    @Test
    public void cancellationBeforeOpenDoesNotCreateOutput() throws Exception {
        AtomicInteger opens = new AtomicInteger();
        ScreenshotSave save = new ScreenshotSave(() -> {
            opens.incrementAndGet();
            return new ByteArrayOutputStream();
        });

        assertFalse(save.isCancelled());
        save.cancel();

        assertTrue(save.isCancelled());
        assertNull(save.open());
        assertEquals(0, opens.get());
    }

    @Test
    public void cancellationAfterOpenDoesNotOpenAgain() throws Exception {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        AtomicInteger opens = new AtomicInteger();
        ScreenshotSave save = new ScreenshotSave(() -> {
            opens.incrementAndGet();
            return output;
        });

        try (OutputStream opened = save.open()) {
            assertSame(output, opened);
            save.cancel();
            assertNull(save.open());
        }
        assertEquals(1, opens.get());
    }

    @Test
    public void cancellationWaitsForAnInProgressOpen() throws Exception {
        CountDownLatch opening = new CountDownLatch(1);
        CountDownLatch releaseOpen = new CountDownLatch(1);
        CountDownLatch cancelling = new CountDownLatch(1);
        CountDownLatch cancelled = new CountDownLatch(1);
        ScreenshotSave save = new ScreenshotSave(() -> {
            opening.countDown();
            try {
                if (!releaseOpen.await(5, TimeUnit.SECONDS)) throw new IOException("Open timed out");
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IOException(error);
            }
            return new ByteArrayOutputStream();
        });
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            Future<OutputStream> opened = executor.submit(save::open);
            assertTrue(opening.await(5, TimeUnit.SECONDS));
            Future<?> cancellation = executor.submit(() -> {
                cancelling.countDown();
                save.cancel();
                cancelled.countDown();
            });
            assertTrue(cancelling.await(5, TimeUnit.SECONDS));
            assertFalse(cancelled.await(100, TimeUnit.MILLISECONDS));
            releaseOpen.countDown();
            opened.get(5, TimeUnit.SECONDS).close();
            cancellation.get(5, TimeUnit.SECONDS);
            assertNull(save.open());
        } finally {
            releaseOpen.countDown();
            executor.shutdownNow();
        }
    }
}
