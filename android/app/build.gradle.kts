plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.ownremote.client"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.ownremote.client"
        minSdk = 26
        targetSdk = 35
        versionCode = 72
        versionName = "1.0.10"
        ndk {
            abiFilters.add("arm64-v8a")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources {
            excludes += setOf("META-INF/versions/**", "META-INF/LICENSE*", "META-INF/NOTICE*")
        }
    }
}
kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.github.webrtc-sdk:android:144.7559.15")
    implementation("org.bouncycastle:bcprov-jdk18on:1.83")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20180813")
}
