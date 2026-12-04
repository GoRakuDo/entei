buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.3.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
        classpath("com.chaquo.python:gradle:17.2.0")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
        // AnkiDroid API (`com.github.ankidroid:Anki-Android:api-vX.Y.Z`) is only
        // published on JitPack. The `:tauri-plugin-modules` library declares it
        // for its own configurations, but `:app`'s runtime classpath resolves
        // the library's dependencies with `:app`'s repositories, so JitPack has
        // to be listed here as well or the APK link step fails with
        // "Could not find com.github.ankidroid:Anki-Android:api-v1.1.0".
        maven { url = uri("https://jitpack.io") }
    }
}

tasks.register("clean").configure {
    delete("build")
}

