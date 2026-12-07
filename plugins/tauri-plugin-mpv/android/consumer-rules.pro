# libmpv JNI native methods and callbacks invoked from libplayer.so (AAR ships an empty proguard.txt)
-keep class dev.jdtech.mpv.** { *; }

# Tauri mpv plugin (reflected by PluginManager) and :mpv isolated Service
-keep class org.gorakudo.entei.mpv.** { *; }
-keepclassmembers class * {
    @app.tauri.annotation.Command <methods>;
}
