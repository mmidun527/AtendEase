# Android terminal implementation status

## Implemented in the current branch
- Native Android Gradle/Kotlin application shell.
- CameraX front-camera preview and continuous ImageAnalysis frames.
- Camera YUV_420_888 to OpenCV BGR conversion, including camera rotation.
- Local YuNet detection and SFace feature extraction using the packaged ONNX model assets.
- Cosine-similarity matching helper using the server's configured threshold.
- Android Keystore AES-256-GCM encrypted local storage for a provisioned employee-template directory and pending punch queue.
- UUID event identifiers, original device-capture timestamp, local creation timestamp, and pending/synced queue state.
- GitHub Actions debug APK build workflow.

## Still required before this is a usable offline attendance terminal
1. Authenticated terminal login and device registration/revocation.
2. Backend API contract for provisioning a tenant-scoped directory with model/version/settings metadata and secure device authorization.
3. Download, validation and atomic replacement of employee templates in the encrypted store.
4. Wire recognized employee identity to the encrypted directory and require stable consecutive matches before accepting.
5. Implement attendance decision parity with backend session reconciliation, cooldown, day boundary, stale-session, shift and night-shift policies. Current local queue's simple alternating IN/OUT is only a placeholder and must not be used for actual attendance.
6. Idempotent authenticated backend ingestion endpoint with a unique event ID constraint, clock-drift handling, audit trail and reconciliation response.
7. WorkManager retry-based synchronization and server acknowledgement handling.
8. Automated Kotlin tests, Python-vs-Android model parity tests, and physical Android testing for camera orientation, low light, multiple faces, process death, airplane mode and clock changes.

## Safety / rollout
The current APK is an engineering preview, not a production attendance terminal. Although local camera inference and encrypted local queue primitives are present, company login, employee provisioning, verified attendance rules and cloud sync are not connected. Do not replace the existing PWA or rely on this APK for payroll/attendance records until the remaining items and real-device tests are complete.
