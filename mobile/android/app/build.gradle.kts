import java.io.File
import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.isFile) {
        keystorePropertiesFile.inputStream().use { load(it) }
    }
}

fun resolveReleaseProp(propKey: String, envKey: String): String? {
    val fromProps = keystoreProperties.getProperty(propKey)?.trim()?.takeIf { it.isNotEmpty() }
    if (fromProps != null) return fromProps
    return System.getenv(envKey)?.trim()?.takeIf { it.isNotEmpty() }
}

fun resolveReleaseSecret(propKey: String, envKey: String): String? {
    val fromProps = keystoreProperties.getProperty(propKey)?.takeIf { it.isNotEmpty() }
    if (fromProps != null) return fromProps
    return System.getenv(envKey)?.takeIf { it.isNotEmpty() }
}

val releaseStorePath = resolveReleaseProp("storeFile", "EQUAXIS_ANDROID_KEYSTORE_PATH")
val releaseStorePassword = resolveReleaseSecret("storePassword", "EQUAXIS_ANDROID_KEYSTORE_PASSWORD")
val releaseKeyAlias = resolveReleaseProp("keyAlias", "EQUAXIS_ANDROID_KEY_ALIAS")
val releaseKeyPassword = resolveReleaseSecret("keyPassword", "EQUAXIS_ANDROID_KEY_PASSWORD")

val releaseStoreFile: File? = releaseStorePath?.let { rawPath ->
    val appRelative = file(rawPath)
    if (appRelative.isFile) appRelative else rootProject.file(rawPath).takeIf { it.isFile } ?: appRelative
}

val missingSigningInputs = buildList {
    if (releaseStorePath == null) add("storeFile (or EQUAXIS_ANDROID_KEYSTORE_PATH)")
    if (releaseStorePassword == null) add("storePassword (or EQUAXIS_ANDROID_KEYSTORE_PASSWORD)")
    if (releaseKeyAlias == null) add("keyAlias (or EQUAXIS_ANDROID_KEY_ALIAS)")
    if (releaseKeyPassword == null) add("keyPassword (or EQUAXIS_ANDROID_KEY_PASSWORD)")
}
val releaseStoreMissingOnDisk = releaseStoreFile != null && !releaseStoreFile.isFile
val releaseUsesDebugKeystore =
    releaseKeyAlias?.equals("androiddebugkey", ignoreCase = true) == true ||
        releaseStoreFile?.name?.equals("debug.keystore", ignoreCase = true) == true
val hasReleaseSigning =
    missingSigningInputs.isEmpty() &&
        !releaseStoreMissingOnDisk &&
        !releaseUsesDebugKeystore &&
        releaseStoreFile != null

android {
    namespace = "dev.equaxis.equaxis_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "dev.equaxis.equaxis_mobile"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseStoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            // Fail-closed: never fall back to debug signing keys for release artifacts.
            // Note: Devices with an existing debug-signed install cannot upgrade in-place to a release-signed build.
            signingConfig = signingConfigs.findByName("release")
        }
    }
}

val releaseSigningTaskRegex = Regex(
    "^(assemble|bundle|package|validateSigning|sign|install|publish).*Release.*$",
    RegexOption.IGNORE_CASE,
)

gradle.taskGraph.whenReady {
    val requiresReleaseSigning = allTasks.any { task ->
        task.project == project && releaseSigningTaskRegex.matches(task.name)
    }
    if (requiresReleaseSigning && !hasReleaseSigning) {
        val reason = buildList {
            if (missingSigningInputs.isNotEmpty()) {
                add("missing signing inputs: ${missingSigningInputs.joinToString(", ")}")
            }
            if (releaseStoreMissingOnDisk && releaseStoreFile != null) {
                add("keystore file not found at ${releaseStoreFile.path}")
            }
            if (releaseUsesDebugKeystore) {
                add("debug keystore or androiddebugkey alias is forbidden for release builds")
            }
        }.joinToString("; ")
        throw GradleException(
            "Release build blocked (fail-closed): Android release signing is not configured ($reason). " +
                "Configure mobile/android/key.properties or EQUAXIS_ANDROID_KEYSTORE_* env vars. " +
                "Debug keystore fallback is disabled; uninstall any prior debug-signed build before installing release."
        )
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
