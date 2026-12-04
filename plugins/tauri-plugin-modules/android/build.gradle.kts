plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("com.chaquo.python")
}

// Java and Kotlin must agree on one JVM target inside a module: the Kotlin
// Gradle plugin defaults `compileDebugKotlin` to 17 while AGP defaults
// `compileDebugJavaWithJavac` to 11 in this project, and the build aborts with
// "Inconsistent JVM-target compatibility detected for tasks". The app module
// pins 1.8 for both, so the library is pinned here in the same explicit way.
android {
    namespace = "org.gorakudo.entei.modules.ankidroid"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86", "x86_64")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

chaquopy {
    defaultConfig {
        version = "3.11"
        buildPython("C:/Users/yosia/AppData/Roaming/uv/python/cpython-3.11-windows-x86_64-none/python.exe")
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
    maven { url = uri("https://jitpack.io") }
}

dependencies {
    implementation(project(":tauri-android"))
    implementation("androidx.appcompat:appcompat:1.6.0")
    implementation("com.google.android.material:material:1.7.0")
    implementation("androidx.core:core-ktx:1.12.0")
    // AnkiDroid API (official JitPack coordinate). This is the library that owns
    // FlashCardsContract + AddContentApi, so the module never hand-rolls the
    // ContentProvider URIs or the provider-spec handshake.
    implementation("com.github.ankidroid:Anki-Android:api-v1.1.0")
}
