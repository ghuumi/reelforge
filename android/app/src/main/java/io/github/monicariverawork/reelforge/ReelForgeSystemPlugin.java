package io.github.monicariverawork.reelforge;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.app.Activity;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.ActivityCallback;

@CapacitorPlugin(name = "ReelForgeSystem")
public final class ReelForgeSystemPlugin extends Plugin {
    /** Every package ReelForge and Reelly? have shipped under: Stable, Experimental and the short-lived public aliases. */
    private static final String[] KNOWN_PACKAGES = {
        "io.github.monicariverawork.reelforge",
        "io.github.monicariverawork.reelforge.experimental",
        "io.github.ghuumiruma.reelforge",
        "io.github.ghuumiruma.reelforge.experimental",
    };

    /** Another known edition, never this one, so the user can open it and make a backup there. */
    private Intent otherLaunch(String packageName) {
        if (packageName == null || packageName.equals(getContext().getPackageName())) return null;
        for (String known : KNOWN_PACKAGES) {
            if (known.equals(packageName)) return getContext().getPackageManager().getLaunchIntentForPackage(packageName);
        }
        return null;
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            PackageManager manager = getContext().getPackageManager();
            String packageName = getContext().getPackageName();
            PackageInfo info = manager.getPackageInfo(packageName, 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            JSObject data = new JSObject();
            data.put("packageName", packageName);
            data.put("versionCode", versionCode);
            data.put("versionName", info.versionName == null ? "" : info.versionName);
            call.resolve(data);
        } catch (PackageManager.NameNotFoundException error) {
            call.reject("Could not read the installed Reelly? version.", error);
        }
    }

    @PluginMethod
    public void otherInstalls(PluginCall call) {
        try {
            PackageManager manager = getContext().getPackageManager();
            JSArray installs = new JSArray();
            for (String known : KNOWN_PACKAGES) {
                if (otherLaunch(known) == null) continue;
                String label = known;
                try {
                    label = manager.getApplicationLabel(manager.getApplicationInfo(known, 0)).toString();
                } catch (PackageManager.NameNotFoundException ignored) {
                    // Removed between the two checks; the package name still identifies it.
                }
                JSObject install = new JSObject();
                install.put("package", known);
                install.put("label", label);
                installs.put(install);
            }
            JSObject data = new JSObject();
            data.put("installs", installs);
            call.resolve(data);
        } catch (SecurityException error) {
            call.reject("Could not check for other ReelForge or Reelly? apps.", error);
        }
    }

    @PluginMethod
    public void openInstall(PluginCall call) {
        try {
            Intent intent = otherLaunch(call.getString("package"));
            JSObject data = new JSObject();
            data.put("opened", intent != null);
            if (intent != null) getActivity().startActivity(intent);
            call.resolve(data);
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open that app.", error);
        }
    }

    @PluginMethod
    public void browseAssets(PluginCall call) {
        startActivityForResult(call, new Intent(getActivity(), AssetBrowserActivity.class), "browserResult");
    }

    @ActivityCallback
    private void browserResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject data = new JSObject();
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            data.put("url", result.getData().getStringExtra("url"));
        }
        call.resolve(data);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", getContext().getPackageName(), null));
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open Android app settings.", error);
        }
    }

    @PluginMethod
    public void openRelease(PluginCall call) {
        String value = call.getString("url");
        Uri uri = value == null ? Uri.EMPTY : Uri.parse(value);
        String path = uri.getPath();
        if (
            !"https".equals(uri.getScheme()) ||
            !"github.com".equals(uri.getHost()) ||
            uri.getPort() != -1 ||
            uri.getUserInfo() != null ||
            path == null ||
            !path.startsWith("/ghuumi/reelforge/releases/")
        ) {
            call.reject("That URL is not a Reelly? release.");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
            call.resolve();
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open the Reelly? release.", error);
        }
    }

    @PluginMethod
    public void background(PluginCall call) {
        if (getActivity().moveTaskToBack(true)) call.resolve();
        else call.reject("Could not move Reelly? to the background.");
    }
}
