# Android terminal implementation status

## Implemented in this branch
- Native Android app with CameraX front-camera preview and local YuNet/SFace inference.
- Existing AtendEase login and company-scoped offline-bundle download.
- HTTPS-only backend URL validation and encrypted terminal token/settings storage.
- Encrypted local employee face-template directory using Android Keystore AES-GCM.
- Company ID, model version and 128-value embedding validation before provisioning.
- Local cosine matching using the company's configured similarity threshold.
- Consecutive-frame and time-window stability gate using company settings.
- Re-arm protection: the same employee must leave the camera frame for the configured re-arm period before another recognition is accepted.

## Current behaviour
The Android app can provision an employee directory and show a stable local identity match. It does not yet create IN/OUT punches. This is intentional: the app must first receive the backend's current session state and reproduce the existing attendance rules without inventing an alternating IN/OUT sequence.

## Remaining before offline attendance can be used
1. Provision each employee's current attendance session / last valid punch and relevant policy state.
2. Implement local punch decisions matching the existing backend session, cooldown, attendance-day boundary, stale-session, shift and night-shift behaviour.
3. Persist offline events transactionally with UUID idempotency keys and original device timestamps.
4. Add authenticated idempotent sync ingestion on the backend, duplicate handling and conflict responses.
5. Add WorkManager retry sync and server acknowledgements.
6. Automated tests, Python-vs-Android parity tests and physical Android testing.

## Rollout safety
Do not use this engineering preview for payroll or real attendance yet. The existing PWA remains the production terminal until local attendance policy parity, sync, and real-device testing are complete.
