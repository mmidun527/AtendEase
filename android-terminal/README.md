# AtendEase Android Terminal

Native Android terminal application for local-first attendance capture.

## Current implementation

- CameraX front-camera preview and frame analysis.
- Local YuNet face detection and SFace feature extraction using the same ONNX models as the Python backend.
- On-device 128-dimensional embedding generation with inference status and timing.
- GitHub Actions debug APK build.

**Current build is a Phase 1 verification app only.** It does not log in, download employee templates, identify employees, create attendance punches or synchronize data. Do not use it as the production attendance terminal yet. Continue using the existing web terminal.

## Build

Open this directory in Android Studio (Giraffe or newer), allow Gradle sync, then build the debug APK. The app uses CameraX and OpenCV Android. Model assets are sourced from ../backend/models at build time so there is one canonical model copy in the repository.

## Phase 1 device validation

1. Install the debug APK on the company Android phone.
2. Open the app and grant camera permission.
3. Check that it reports **Face detected • SFace embedding ready** when one face is visible.
4. Confirm it reports no face / multiple faces correctly.
5. Record inference time and check for overheating, crashes or camera stalls during a 10-minute run.
6. For numerical parity, compare Android and Python outputs from the exact same test frame before approving the model pipeline.

## Security and rollout

- Never store enrollment photographs on the device.
- Store face templates encrypted at rest with an Android Keystore-backed key.
- Bind terminal credentials to a company and registered device.
- Treat device timestamps as untrusted; preserve both device and server receipt times.
- Do not enable offline punching until signed/idempotent offline events and admin reconciliation are implemented.
