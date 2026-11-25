# Android terminal implementation status

## Added in this increment
- Native Android Gradle/Kotlin application shell.
- CameraX front-camera preview.
- OpenCV Android dependency and YuNet/SFace asset loading.
- Local SFace feature extraction and cosine-similarity matcher using the backend threshold/model version.
- GitHub Actions debug APK build.

## Not complete yet (must not be represented as production-ready)
1. CameraX ImageAnalysis frame conversion and continuous recognition/stability logic.
2. Secure company/terminal login and device registration.
3. Downloading and verifying tenant-specific employee templates/configuration.
4. Android Keystore encryption and Room-backed employee/punch persistence.
5. Local IN/OUT decision logic matching the backend attendance/session rules.
6. Idempotent authenticated sync API and server-side duplicate protection/reconciliation.
7. Model parity tests against Python outputs and physical-device performance testing.

The app currently shows a camera preview and has an isolated model engine. It does not yet create attendance punches offline. Existing web terminal must remain in use until the above items are completed and tested.
