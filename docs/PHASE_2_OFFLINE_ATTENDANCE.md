# Phase 2 — Offline Attendance (implementation progress)

## Current product boundary
- The web application's Face terminal is an online-only browser terminal. It does not record attendance while offline.
- The earlier browser prototype's **Prepare offline data** action has been removed from the web terminal UI. Cached browser employee data and similarity-matching helpers are not an enabled attendance workflow.
- Offline face recognition, local punch storage and queued synchronization belong to the dedicated native Android terminal APK. Keep its Android Keystore storage, local YuNet/SFace pipeline and sync worker independent from browser terminal code.
- Direct web-terminal users to the official Android app download page: https://www.atendease.com/download.

## Implemented in this branch
- IndexedDB stores pending punch metadata and a company-scoped offline employee directory.
- The backend exposes an authenticated `GET /api/terminal/offline-bundle` endpoint containing only the signed-in company's active employees, compatible 128-value SFace templates, model version, similarity threshold and terminal settings. Enrollment photographs are not returned.
- Offline directory data is encrypted at rest with AES-256-GCM. The encryption key is derived from the signed-in bearer token using PBKDF2-SHA-256 (310,000 iterations); the random salt and IV are stored alongside ciphertext.
- An earlier browser-terminal prototype exposed a **Prepare offline data** action. It has been removed from the current web terminal because the browser recognition and offline-punch workflow was never completed.
- A pure local cosine-similarity matcher compares a supplied 128-value probe embedding against the cached SFace templates using the server's configured threshold.
- Service-worker navigation now falls back to the cached application shell rather than always displaying the offline holding page.
- Unit tests cover punch record validation and cosine-similarity matching.

## Still required before offline punching can be enabled
- Browser-side YuNet detection, face alignment/cropping and SFace embedding extraction that is numerically compatible with OpenCV's `FaceDetectorYN` and `FaceRecognizerSF`. The current frontend does not contain a verified browser runtime for these OpenCV face APIs. Similarity matching alone cannot identify a face from a camera frame.
- Integrate that inference pipeline into the terminal, including no-face/multiple-face states, frame stability, cooldown and re-arm behavior.
- Persist actual offline IN/OUT events only after local recognition is verified, with company ID, employee ID, UUID, original device timestamp, creation timestamp, clock offset and pending state.
- Add safe server reconciliation/idempotency in Phase 3; do not post offline records to the existing one-time-token auto-punch endpoint.
- Verify on the actual native Android APK: first provisioning online, airplane-mode cold start, camera permissions, local recognition, app restart, storage pressure and reconnection.
  
## Important operational status
**Browser offline attendance is not enabled.** The web Face terminal always requires a live connection to verify employees and record punches. The native Android APK has its own offline attendance implementation and must be prepared and tested independently. Do not use browser cached employee data as evidence that the web terminal can record offline.

## Security notes
- No original face photos are copied into browser storage.
- Face embeddings are encrypted with AES-GCM. Access depends on the signed-in token being available locally; sign-in/refresh behavior after token expiry or browser session loss must be validated on Android.
- IndexedDB is still origin-scoped browser storage and device access must be restricted. Use HTTPS and a managed/locked terminal device.
- Phase 3 synchronization is intentionally not included.

## Verification
The repository connector does not provide an execution environment for running npm tests or the Vite build. Tests have been added but must be run from `frontend/` with `npm test` and `npm run build`. Physical Android-device verification remains mandatory.
