# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Valhalla's Kotlin/JNI bridge is instantiated and invoked via reflection in ValhallaPlugin.kt
# (Class.forName("com.valhalla.valhalla.ValhallaKotlin") + route(String, String)).
# Keep the whole library so R8 does not rename/remove it or its JNI entry point.
-keep class com.valhalla.valhalla.** { *; }

# Capacitor plugins (ValhallaPlugin, FilesystemPlugin, GeolocationPlugin) are kept by
# Capacitor's own consumer rules (@CapacitorPlugin / @PluginMethod). Keep our app package
# as a safety net for manifest entry points and plugin registration.
-keep class tn.atlas.maps.** { *; }
