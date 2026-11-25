# AtendEase Android Terminal

Native Android terminal application for local-first attendance capture.

## Current implementation status

This project is being introduced alongside the existing React PWA. The Android app is intended to:
- authenticate a terminal while online;
- download the tenant-scoped employee face-template bundle and attendance policy;
- run YuNet/SFace face detection and embedding locally on the Android device;
- record IN/OUT events in a local database while offline;
- upload queued events idempotently when connectivity returns.

**Do not use this starter as a production attendance terminal yet.** Local camera inference, durable event sync, terminal-specific authentication, and on-device validation must pass before rollout. The existing PWA remains the production terminal until then.

## Build

Open this directory in Android Studio (Giraffe or newer), allow Gradle sync, then build the debug APK. The app uses CameraX and OpenCV Android. Model assets are sourced from `../backend/models` at build time so there is one canonical model copy in the repository.

## Security and rollout

- Never store enrollment photographs on the device.
- Store face templates encrypted at rest with an Android Keystore-backed key.
- Bind terminal credentials to a company and registered device.
- Treat device timestamps as untrusted; preserve both device and server receipt times.
- Do not enable offline punching until the backend accepts signed/idempotent offline events and admin reconciliation is available.
