import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.teleflock.android"
    compileSdk = 37

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.appcompat:appcompat:1.6.0")
    // ProcessLifecycleOwner: the app as a whole entering and leaving the front (RustBridge). The
    // app's version.
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    implementation(project(":tauri-android"))
    // PreviewLinks, FileChooser, NotifyArgs … (JVM unit tests: `./gradlew :tauri-plugin-teleflock-android:testDebugUnitTest`).
    testImplementation("junit:junit:4.13.2")
    // Android's org.json is a stub in JVM unit tests (NotifyArgs parses with it).
    testImplementation("org.json:json:20260814")
}
