allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

val newBuildDir: Directory =
    rootProject.layout.buildDirectory
        .dir("../../build")
        .get()
// Flutter canonicalizes AOT output paths. Use the same physical directory in
// Gradle when build/ is a symlink, so native staging sees the compiled app.
val canonicalBuildDir: Directory = rootProject.layout.dir(
    providers.provider { newBuildDir.asFile.canonicalFile }
).get()
rootProject.layout.buildDirectory.value(canonicalBuildDir)

subprojects {
    val newSubprojectBuildDir: Directory = canonicalBuildDir.dir(project.name)
    project.layout.buildDirectory.value(newSubprojectBuildDir)
}
// Some plugins (e.g. flutter_pcm_sound) still compile against SDK 33, which their own AndroidX
// dependencies reject. Compile every Android library plugin against SDK 36, like the app.
subprojects {
    plugins.withId("com.android.library") {
        extensions.getByType(com.android.build.api.variant.LibraryAndroidComponentsExtension::class.java).finalizeDsl { android ->
            if ((android.compileSdk ?: 0) < 36) android.compileSdk = 36
        }
    }
}
subprojects {
    project.evaluationDependsOn(":app")
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
