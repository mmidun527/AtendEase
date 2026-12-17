# AtendEase Android Terminal

Native Android terminal app for local-first attendance.

## Implemented
- CameraX with local YuNet/SFace face inference.
- Secure company Terminal-account login and one-device registration.
- Device-bound session validation and encrypted credential storage.
- Download/refresh of active company employee details, available SFace templates, department metadata, attendance settings and active shift rules.
- Bundle schema/company/model/vector/checksum validation before saving.
- AES-256-GCM encrypted local bundle using an Android Keystore key and atomic file replacement.

## Employee data download
Sign in with the company's Terminal account, then tap **Download / refresh employee data**. The app downloads only active employees and their compatible face templates; enrollment photos are never downloaded. The app displays employee/template counts. A previously downloaded bundle remains available if refresh fails.

The local directory is retained on sign-out for the later offline-attendance phase. It is not used for recognition or punching yet.

## Backend
The Android client uses `https://atendease-api.onrender.com` in `TerminalApi.kt`. Update this constant if the Render API URL changes.

## Current limitations
Phase 3 stores the encrypted employee directory and configuration only. Employee matching, automatic IN/OUT decisions, offline punch storage and cloud synchronization are later phases. Continue using the existing web terminal for production attendance.
