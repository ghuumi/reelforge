package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertEquals;

import org.junit.Test;
import java.lang.reflect.Field;
import java.util.concurrent.atomic.AtomicInteger;

public class ReelForgeSystemPluginTest {
    private static void resumed(ReelForgeSystemPlugin plugin) throws Exception {
        Field field = ReelForgeSystemPlugin.class.getDeclaredField("activityResumed");
        field.setAccessible(true);
        field.setBoolean(plugin, true);
    }

    @Test
    public void pausedHandoffWaitsForResumeAndRunsOnlyOnce() throws Exception {
        ReelForgeSystemPlugin plugin = new ReelForgeSystemPlugin();
        AtomicInteger launched = new AtomicInteger();
        AtomicInteger cancelled = new AtomicInteger();
        try {
            plugin.handoffWhenResumed(launched::incrementAndGet, cancelled::incrementAndGet);
            plugin.resumeReleaseHandoffs();
            assertEquals(0, launched.get());
            resumed(plugin);
            plugin.handleOnPause();
            plugin.resumeReleaseHandoffs();
            assertEquals(0, launched.get());
            resumed(plugin);
            plugin.resumeReleaseHandoffs();
            plugin.resumeReleaseHandoffs();
            assertEquals(1, launched.get());
            assertEquals(0, cancelled.get());
        } finally {
            plugin.handleOnDestroy();
        }
    }

    @Test
    public void foregroundHandoffRunsImmediately() throws Exception {
        ReelForgeSystemPlugin plugin = new ReelForgeSystemPlugin();
        AtomicInteger launched = new AtomicInteger();
        try {
            resumed(plugin);
            plugin.handoffWhenResumed(launched::incrementAndGet, () -> {});
            assertEquals(1, launched.get());
        } finally {
            plugin.handleOnDestroy();
        }
    }

    @Test
    public void destroyedActivityCancelsPendingAndLateHandoffs() {
        ReelForgeSystemPlugin plugin = new ReelForgeSystemPlugin();
        AtomicInteger launched = new AtomicInteger();
        AtomicInteger cancelled = new AtomicInteger();
        plugin.handoffWhenResumed(launched::incrementAndGet, cancelled::incrementAndGet);
        plugin.handleOnDestroy();
        plugin.resumeReleaseHandoffs();
        plugin.handoffWhenResumed(launched::incrementAndGet, cancelled::incrementAndGet);
        assertEquals(0, launched.get());
        assertEquals(2, cancelled.get());
    }

    @Test
    public void releaseDeadlineAllowsLargeDownloadsAtOneMebibitPerSecond() {
        long mebibyte = 1024L * 1024;
        long small = ReelForgeSystemPlugin.releaseDeadlineDurationMs(mebibyte);
        long medium = ReelForgeSystemPlugin.releaseDeadlineDurationMs(128 * mebibyte);
        long maximum = ReelForgeSystemPlugin.releaseDeadlineDurationMs(1024 * mebibyte);

        assertTrue(small > 0);
        assertTrue(medium > small);
        assertTrue(maximum > medium);
        assertTrue(maximum >= 1024L * 8 * 1000);
        assertTrue(maximum < 3L * 60 * 60 * 1000);
    }
}
