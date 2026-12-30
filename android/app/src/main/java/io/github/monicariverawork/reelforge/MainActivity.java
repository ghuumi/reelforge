package io.github.monicariverawork.reelforge;

import android.content.Context;
import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

/**
 * Hosts the web editor in Capacitor's WebView bridge.
 *
 * Reelly? has no native editing screen today: plugins, lifecycle and the JavaScript
 * bridge are configured by Capacitor, while React owns routing and application state.
 */
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ReelForgeIdentityPlugin.class);
        registerPlugin(ReelForgeLibraryPlugin.class);
        registerPlugin(ReelForgeHttpPlugin.class);
        registerPlugin(ReelForgeSystemPlugin.class);
        registerPlugin(ReelForgeFolderPlugin.class);
        registerPlugin(ReelForgeScreenRecordingPlugin.class);
        super.onCreate(savedInstanceState);
        Context app = getApplicationContext();
        new Thread(() -> LegacyBackgroundDownloadMigration.run(app)).start();
        if (bridge != null) {
            getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    bridge.triggerWindowJSEvent("reelforgeBack");
                }
            });
        }
    }
}
