# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# ---------------------------------------------------------------------------
# Entei: R8 keep rules for classes reachable only via reflection / JNI / manifest
# ---------------------------------------------------------------------------

# MainActivity: Android entry point, instantiated by name from AndroidManifest.xml.
-keep class org.gorakudo.entei.MainActivity { *; }

# Tauri Plugin subclasses (@TauriPlugin): discovered and instantiated via JNI
# by fully-qualified class name from the Rust plugin registry.
-keep @app.tauri.annotation.TauriPlugin class * { *; }

# @Command-annotated methods: invoked by name via JNI from the Rust invoke router.
-keepclassmembers class * {
    @app.tauri.annotation.Command *;
}

# AnkiFileProvider: ContentProvider declared by authority in AndroidManifest.xml.
-keep class org.gorakudo.entei.modules.ankidroid.AnkiFileProvider { *; }

# AnkiDroid ContentProvider contract + API library: URI/column String constants
# and nested classes must not be renamed or stripped.
-keep class com.ichi2.anki.FlashCardsContract { *; }
-keep class com.ichi2.anki.FlashCardsContract$* { *; }
-keep class com.ichi2.anki.api.** { *; }

# InsetsBridge: WebView @JavascriptInterface accessed dynamically by JS
-keep class org.gorakudo.entei.MainActivity$InsetsBridge { *; }
-keepclassmembers class org.gorakudo.entei.MainActivity$InsetsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
