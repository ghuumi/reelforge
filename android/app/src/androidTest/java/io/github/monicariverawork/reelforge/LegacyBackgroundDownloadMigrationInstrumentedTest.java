package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Environment;
import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class LegacyBackgroundDownloadMigrationInstrumentedTest {
    private Context context;
    private File known;
    private File unrelated;

    @Before
    public void setUp() throws Exception {
        context = ApplicationProvider.getApplicationContext();
        File downloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        String suffix = Long.toString(System.nanoTime());
        known = new File(downloads, "ReelForge/test_" + suffix);
        unrelated = new File(downloads, "ReelForge/unrelated_" + suffix);
        assertTrue(known.mkdirs());
        assertTrue(unrelated.mkdirs());
    }

    @After
    public void tearDown() {
        removeTree(known);
        removeTree(unrelated);
        preferences().edit().clear().commit();
    }

    @Test
    public void cancelsRecordedIdsThenCleansAndClearsPreferences() throws Exception {
        String id = known.getName();
        String raw =
            "[{\"id\":\"" + id + "\",\"parts\":[{\"downloadId\":11},{\"downloadId\":12},{\"downloadId\":11}]}]";
        assertTrue(preferences().edit().putString(LegacyBackgroundDownloadMigration.JOBS, raw).commit());
        List<Long> removed = new ArrayList<>();

        boolean complete = LegacyBackgroundDownloadMigration.migrate(context, ids -> {
            for (long idToRemove : ids) removed.add(idToRemove);
        });

        assertTrue(complete);
        assertEquals(2, removed.size());
        assertEquals(Long.valueOf(11), removed.get(0));
        assertEquals(Long.valueOf(12), removed.get(1));
        assertFalse(known.exists());
        assertTrue(unrelated.isDirectory());
        assertFalse(preferences().contains(LegacyBackgroundDownloadMigration.JOBS));
    }

    @Test
    public void retainsPreferencesWhenAJobIdIsUnsafe() throws Exception {
        String raw = "[{\"id\":\"../outside\",\"parts\":[{\"downloadId\":11}]}]";
        assertTrue(preferences().edit().putString(LegacyBackgroundDownloadMigration.JOBS, raw).commit());

        try {
            LegacyBackgroundDownloadMigration.migrate(context, ids -> {});
        } catch (IllegalArgumentException expected) {
            assertEquals(raw, preferences().getString(LegacyBackgroundDownloadMigration.JOBS, null));
            assertTrue(unrelated.isDirectory());
            return;
        }
        throw new AssertionError("Expected an unsafe legacy job id to fail migration");
    }

    private SharedPreferences preferences() {
        return context.getSharedPreferences(
            LegacyBackgroundDownloadMigration.PREFERENCES,
            Context.MODE_PRIVATE
        );
    }

    private static void removeTree(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) removeTree(child);
        }
        file.delete();
    }
}
