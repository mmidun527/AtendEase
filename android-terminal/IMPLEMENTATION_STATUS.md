# Android terminal implementation status

## Phase 1 — Local face inference
- CameraX ImageAnalysis connected to OpenCV YuNet/SFace.
- Upright BGR conversion, normalized 128-value embedding validation and inference status/timing.
- Tested on the company Android phone by the project owner.

## Phase 2 — Secure Android terminal login
- Native Android app authenticates through the existing FastAPI login endpoint using an explicit Android client type.
- Only company Terminal accounts can use the native app.
- First login registers one stable installation ID and device model to the Terminal account.
- Other installations are rejected until an Admin resets the device binding.
- Device-bound token claims are checked against the active registered device on every authenticated request.
- Android stores token and installation ID using Android Keystore-backed encrypted preferences.
- Saved sessions are validated on launch; sign out revokes the server session when online.
- Company-scoped Admin API endpoints list, revoke and reset Android terminal registrations.
- Existing web/PWA login and Admin Dashboard UI remain unchanged.

## Remaining
1. Phase 3: download and verify company-specific employee templates and attendance settings; encrypt biometric templates locally.
2. Phase 4: local employee matching, IN/OUT decisions and durable punch queue.
3. Phase 5: idempotent cloud sync and server reconciliation.
4. Phase 6: Admin Dashboard reporting integration.
5. Phase 7: full device and production release testing.

Phase 2 does not download employees or create attendance punches. Keep using the existing web terminal for production attendance.
