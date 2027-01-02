package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReelForgeSystemPluginTest {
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
