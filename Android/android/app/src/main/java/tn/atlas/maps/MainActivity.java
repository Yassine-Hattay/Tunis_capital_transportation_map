package tn.atlas.maps;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.util.Log;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Temporary diagnostics: confirms this APK build is running.
        Log.i("AtlasPrefs", "MainActivity onCreate (build with prefs debug)");
        // Register the Valhalla plugin BEFORE super.onCreate()
        registerPlugin(ValhallaPlugin.class);
        super.onCreate(savedInstanceState);
    }
}