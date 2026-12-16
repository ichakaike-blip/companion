# companion

Ichaka companion

## Android release verification

Build with `flutter build apk --release`, then verify the actual package before
publishing it:

```bash
python3 tool/verify_release_apk.py build/app/outputs/flutter-apk/app-release.apk
```

Every ABI containing `libflutter.so` must also contain its matching ELF
`libapp.so`. A successful Gradle build and a valid signature alone do not prove
that Flutter can start. Launch the packaged APK on an Android test device too.

This VM's `build/` points to `/mnt/build-data/companion/build`. Android's Gradle
configuration resolves that location to its canonical path so Flutter's AOT
outputs and Gradle's native-library staging agree after storage relocation.

## Getting Started

This project is a starting point for a Flutter application.

A few resources to get you started if this is your first Flutter project:

- [Learn Flutter](https://docs.flutter.dev/get-started/learn-flutter)
- [Write your first Flutter app](https://docs.flutter.dev/get-started/codelab)
- [Flutter learning resources](https://docs.flutter.dev/reference/learning-resources)

For help getting started with Flutter development, view the
[online documentation](https://docs.flutter.dev/), which offers tutorials,
samples, guidance on mobile development, and a full API reference.
