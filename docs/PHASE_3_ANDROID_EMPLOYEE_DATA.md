# Phase 3 — Download and securely store company employee data

## Scope
- Extend the authenticated terminal offline-bundle response with employee department metadata, complete attendance settings, active shift rules, model version, threshold, counts and a SHA-256 integrity checksum.
- Keep the response strictly scoped to the authenticated company and active employees.
- Return only face embeddings; never return enrollment photos.
- Add Android download/refresh action using the existing authenticated terminal session.
- Validate schema version, company ID, model version, employee/template relationships, vector dimensions, finite values and checksum before accepting a bundle.
- Encrypt the complete bundle at rest with AES-256-GCM using a non-exportable Android Keystore key and atomic file replacement.
- Keep the existing saved bundle when a refresh fails.
- Show employee/template counts and the last generated timestamp.

## Security boundary
- HTTPS only; no enrollment photos are downloaded.
- The Android app verifies that the returned company ID matches the signed-in company's ID.
- The checksum detects transfer/corruption errors; it is not a replacement for HTTPS authentication.
- Local data is not used for face matching or punching in this phase.
- Sign out retains the encrypted directory for the later offline attendance phase; it does not clear biometric data.

## Validation checklist
1. Sign in with a company Terminal account and tap Download/refresh employee data.
2. Confirm only active employees and available 128-value templates are included.
3. Confirm departments and attendance/shift settings are present.
4. Confirm the app displays employee/template counts and timestamp.
5. Force-close/reopen and confirm the saved bundle can be decrypted and read.
6. Disable internet after a successful download; confirm stored summary remains available.
7. Trigger a failed refresh and confirm the previous valid encrypted bundle remains intact.
8. Verify a company-A token cannot retrieve company-B records.
9. Verify the payload contains no enrollment image/photo data.

Phase 3 does not identify employees or create attendance punches.
