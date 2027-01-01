package tn.atlas.maps;

import com.getcapacitor.BridgeActivity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

public class MainActivity extends BridgeActivity {
    private boolean updateLaunched = false;
    private boolean storeLaunched = false;
    private boolean wasPaused = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Temporary diagnostics: confirms this APK build is running.
        Log.i("AtlasPrefs", "MainActivity onCreate (build with prefs debug)");
        // Register the Valhalla plugin BEFORE super.onCreate()
        registerPlugin(ValhallaPlugin.class);
        super.onCreate(savedInstanceState);
        // JS bridge for the "Finalizing last steps" flow: opens the Play Store page
        // for the package that renders the WebView (Chrome / Android System WebView).
        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) webView.addJavascriptInterface(new UpdateBridge(), "AtlasUpdate");
        } catch (Exception e) {
            Log.w("AtlasUpdate", "Could not add update bridge: " + e.getMessage());
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        wasPaused = true;
    }

    @Override
    public void onResume() {
        super.onResume();
        boolean cameBack = wasPaused;
        wasPaused = false;
        if (storeLaunched && cameBack) {
            // The user came back from the Play Store page: let the page restart once.
            storeLaunched = false;
            updateLaunched = false;
            runJs("window.atlasResumeAfterStore&&window.atlasResumeAfterStore()");
        }
    }

    private void runJs(final String code) {
        try {
            runOnUiThread(() -> {
                try {
                    WebView webView = getBridge().getWebView();
                    if (webView != null) webView.evaluateJavascript(code, null);
                } catch (Exception e) {
                    Log.w("AtlasUpdate", "runJs failed: " + e.getMessage());
                }
            });
        } catch (Exception e) {
            Log.w("AtlasUpdate", "runJs failed: " + e.getMessage());
        }
    }

    public class UpdateBridge {
        @JavascriptInterface
        public void updateWebView() {
            runOnUiThread(() -> {
                if (updateLaunched) return;
                updateLaunched = true;
                if (openStoreForCurrentWebView()) {
                    storeLaunched = true;
                    wasPaused = false;
                } else {
                    updateLaunched = false;
                    runJs("window.atlasStoreOpenFailed&&window.atlasStoreOpenFailed()");
                }
            });
        }
    }

    private boolean openStoreForCurrentWebView() {
        String current = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PackageInfo info = WebView.getCurrentWebViewPackage();
                if (info != null) current = info.packageName;
            }
        } catch (Exception e) {
            Log.w("AtlasUpdate", "Could not read WebView package: " + e.getMessage());
        }
        String[] candidates = new String[] { current, "com.google.android.webview", "com.android.chrome", "com.android.webview" };
        for (String id : candidates) {
            if (id == null || id.isEmpty()) continue;
            if (openStorePage(id)) return true;
        }
        Log.w("AtlasUpdate", "Could not open the Play Store page");
        return false;
    }

    private boolean openStorePage(String packageName) {
        try {
            Intent store = new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + packageName));
            startActivity(store);
            return true;
        } catch (Exception ignored) { }
        try {
            Intent web = new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + packageName));
            startActivity(web);
            return true;
        } catch (Exception ignored) { }
        return false;
    }
}
