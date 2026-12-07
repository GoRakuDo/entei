plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// Java and Kotlin must agree on one JVM target inside a module: the Kotlin
// Gradle plugin defaults `compileDebugKotlin` to 17 while AGP defaults
// `compileDebugJavaWithJavac` to 11 in this project, and the build aborts with
// "Inconsistent JVM-target compatibility detected for tasks". The app module
// pins 1.8 for both, so the library is pinned here in the same explicit way.
android {
    namespace = "org.gorakudo.entei.mpv"
    compileSdk = 37

    defaultConfig {
        minSdk = 26
        // Ship keep rules to consumers so that when the app module builds with
        // `isMinifyEnabled = true` (Release APK), R8 does not strip the libmpv
        // JNI callbacks (`dev.jdtech.mpv.MPVLib.eventProperty` / `event` /
        // `logMessage`) nor this plugin's reflection-discovered classes. The
        // io.github.midasvo:libmpv:1.4.0 AAR ships a 0-byte proguard.txt, so
        // without these rules `observeProperty` never fires on Release.
        consumerProguardFiles("consumer-rules.pro")
        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86", "x86_64")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8
    }
}

repositories {
    google()
    mavenCentral()
}

dependencies {
    implementation(project(":tauri-android"))
    // `Plugin.onDestroy(activity: AppCompatActivity)` and its sibling lifecycle
    // hooks take an `AppCompatActivity`, so the appcompat class must be on the
    // module classpath for the override to resolve.
    implementation("androidx.appcompat:appcompat:1.6.0")
    // libmpv for Android: a prebuilt AAR carrying `libmpv.so` + `libplayer.so`
    // and the `dev.jdtech.mpv.MPVLib` JNI wrapper. This is the ONLY mpv on the
    // device — the Rust half deliberately does not `dlopen` its own copy on
    // Android, so there is exactly one engine painting into the SurfaceView.
    // The AAR ships binaries for the ABIs filtered above; WebView2 cannot
    // decode HEVC Main 10 / DTS / TrueHD, which is why native mpv exists.
    implementation("io.github.midasvo:libmpv:1.4.0")
}
