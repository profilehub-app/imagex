import groovy.json.JsonSlurper
import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
}

val frontendDir = file("../../frontend-mobile-preview")
val frontendDistDir = file("../../frontend-mobile-preview/dist")
val frontendPackageJson = file("../../frontend-mobile-preview/package.json")
val webBundleVersion: String = run {
  if (frontendPackageJson.exists()) {
    val parsed = JsonSlurper().parse(frontendPackageJson) as Map<*, *>
    (parsed["version"] as? String)?.trim().takeUnless { it.isNullOrEmpty() } ?: "0.0.0"
  } else {
    "0.0.0"
  }
}

val keystoreProps = Properties()
val keystorePropsFile = rootProject.file("keystore.properties")
if (keystorePropsFile.isFile) {
  keystorePropsFile.inputStream().use { keystoreProps.load(it) }
}
val releaseStorePath = (keystoreProps.getProperty("storeFile") ?: System.getenv("IMAGEX_KEYSTORE_PATH") ?: "").trim()
val releaseStorePassword = (keystoreProps.getProperty("storePassword") ?: System.getenv("IMAGEX_KEYSTORE_PASSWORD") ?: "").trim()
val releaseKeyAlias = (keystoreProps.getProperty("keyAlias") ?: System.getenv("IMAGEX_KEY_ALIAS") ?: "").trim()
val releaseKeyPassword = (keystoreProps.getProperty("keyPassword") ?: System.getenv("IMAGEX_KEY_PASSWORD") ?: "").trim()
val releaseStoreFile: File? = if (releaseStorePath.isNotEmpty()) {
  val candidate = File(releaseStorePath)
  if (candidate.isAbsolute) candidate else rootProject.file(releaseStorePath)
} else {
  null
}
val hasReleaseSigning = releaseStoreFile != null &&
  releaseStoreFile.isFile &&
  releaseStorePassword.isNotEmpty() &&
  releaseKeyAlias.isNotEmpty() &&
  releaseKeyPassword.isNotEmpty()

android {
  namespace = "com.example.imagex"
  compileSdk = 36
  defaultConfig {
    applicationId = "com.imagex.app"
    minSdk = 26
    targetSdk = 36
    versionCode = 3
    versionName = "6.5.0"
    buildConfigField("String", "WEB_BUNDLE_VERSION", "\"$webBundleVersion\"")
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
      isMinifyEnabled = false
      if (hasReleaseSigning) {
        signingConfig = signingConfigs.getByName("release")
      }
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(17)
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  // Core Android dependencies
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.webkit)
  implementation(libs.zxing.android.embedded)

  // Arch Components
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)

  // Compose
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  // Tooling
  debugImplementation(libs.androidx.compose.ui.tooling)
  // Instrumented tests
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  // Local tests: jUnit, coroutines, Android runner
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  // Instrumented tests: jUnit rules and runners
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)
}

val webAssetsOutputDir = layout.projectDirectory.dir("src/main/assets/web")

val syncWebAssets = tasks.register<Sync>("syncWebAssets") {
  val sourceDir = layout.projectDirectory.dir("../../frontend-mobile-preview/dist")
  val indexFile = sourceDir.file("index.html").asFile
  onlyIf { indexFile.isFile }
  from(sourceDir)
  into(webAssetsOutputDir)
}

tasks.named("preBuild") {
  dependsOn(syncWebAssets)
}
