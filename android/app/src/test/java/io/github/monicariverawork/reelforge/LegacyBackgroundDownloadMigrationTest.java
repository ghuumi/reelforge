package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class LegacyBackgroundDownloadMigrationTest {
    private File root;

    @Before
    public void setUp() throws IOException {
        root = new File("build/legacy-download-migration-test", Long.toString(System.nanoTime()));
        assertTrue(root.mkdirs());
    }

    @After
    public void tearDown() throws IOException {
        removeTestTree(root);
    }

    @Test
    public void removesOnlyTheKnownJobDirectory() throws IOException {
        File owner = new File(root, "ReelForge");
        File known = new File(owner, "known_job");
        File unrelated = new File(owner, "unrelated");
        assertTrue(new File(known, "nested").mkdirs());
        assertTrue(unrelated.mkdirs());
        Files.write(new File(known, "nested/media.part").toPath(), "old".getBytes(StandardCharsets.UTF_8));
        Files.write(new File(unrelated, "keep.txt").toPath(), "keep".getBytes(StandardCharsets.UTF_8));

        LegacyBackgroundDownloadMigration.deleteJobDirectories(root, Arrays.asList("known_job"));

        assertFalse(known.exists());
        assertTrue(new File(unrelated, "keep.txt").isFile());
    }

    @Test
    public void rejectsTraversalJobIds() throws IOException {
        File outside = new File(root.getParentFile(), "outside.txt");
        Files.write(outside.toPath(), "keep".getBytes(StandardCharsets.UTF_8));
        try {
            LegacyBackgroundDownloadMigration.deleteJobDirectories(root, Arrays.asList("../outside"));
            fail("Expected an invalid legacy job id to be rejected");
        } catch (IllegalArgumentException expected) {
            assertTrue(outside.isFile());
        } finally {
            Files.deleteIfExists(outside.toPath());
        }
    }

    @Test
    public void deletesASymlinkWithoutFollowingIt() throws IOException {
        File owner = new File(root, "ReelForge");
        File known = new File(owner, "known");
        File outside = new File(root, "outside");
        assertTrue(known.mkdirs());
        assertTrue(outside.mkdirs());
        File outsideFile = new File(outside, "keep.txt");
        Files.write(outsideFile.toPath(), "keep".getBytes(StandardCharsets.UTF_8));
        Files.createSymbolicLink(new File(known, "redirect").toPath(), outside.toPath().toAbsolutePath());

        LegacyBackgroundDownloadMigration.deleteOwnedTree(root, known);

        assertFalse(known.exists());
        assertTrue(outsideFile.isFile());
    }

    private static void removeTestTree(File file) throws IOException {
        if (file == null || !file.exists()) return;
        if (file.isDirectory() && !Files.isSymbolicLink(file.toPath())) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) removeTestTree(child);
        }
        Files.deleteIfExists(file.toPath());
    }
}
