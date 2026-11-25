# Android terminal implementation status

## Implemented in the current branch
- Native Android Gradle/Kotlin application shell with CameraX front-camera preview.
- Camera YUV_420_888 to OpenCV BGR conversion and local YuNet/SFace feature extraction.
- Local cosine-similarity matching against employee face templates.
- Android Keystore-backed AES-256-GCM encrypted employee-directory and punch-queue storage.
- Existing AtendEase authentication endpoint integrated for first-time terminal sign-in.
- Tenant-scoped employee/template download through the existing `/api/terminal/offline-bundle` endpoint.
- Company ID and face-model version validation before provisioning.
- Terminal token and connection settings stored using Android EncryptedSharedPreferences.
- Employee directory saved in encrypted local storage; camera recognition displays local employee match.
- GitHub Actions debug APK build workflow.

## Not yet implemented — do not use for real attendance
1. Device registration, device-specific revocation and terminal session lifecycle.
2. Backend idempotent offline punch-ingestion endpoint and WorkManager retry sync.
3. Verified local attendance decision parity (IN/OUT, cooldown, day boundary, shift/night rules, stale-session policy).
4. Stable consecutive-frame acceptance and anti-spoof/liveness checks.
5. Automated tests, Android/Python model parity tests and physical Android validation.

## Important limitations
- Sign-in currently accepts an existing AtendEase user with the `terminal` or `admin` role. The offline-bundle endpoint remains protected by the existing authenticated-user dependency and is company-scoped.
- Provisioning requires internet access. The token expires according to the backend's existing login policy; reauthentication is required when it expires.
- The app currently identifies employees locally but deliberately does not create attendance punches. The existing PWA remains the production attendance terminal until the remaining items and real-device tests are completed.
- This is an engineering preview, not a production payroll/attendance terminal.
