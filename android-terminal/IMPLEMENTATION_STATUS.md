# Android terminal implementation status

## Implemented in this branch
- Native Android CameraX terminal with local YuNet/SFace face recognition.
- Existing AtendEase login and tenant-scoped employee directory/template provisioning.
- Encrypted Android Keystore-backed employee directory, terminal credentials and offline punch queue.
- Company/model validation and server-provisioned employee session state (next IN/OUT, stale-review state and last punch time).
- Configurable local face threshold, consecutive-frame stability and re-arm protection.
- Local attendance event queue with UUID idempotency keys, face confidence and device capture timestamps.
- Local punch sequencing based on the provisioned session state and queued events.
- Local enforcement of configured punch cooldown.
- Network-constrained WorkManager job for automatic background synchronization.
- Backend `POST /api/terminal/offline-punches/sync` with tenant scoping, UUID idempotency receipts, chronological replay, employee/face-confidence/timestamp validation, session sequence validation, cooldown enforcement and stale-session review handling.
- Server daily attendance recalculation after successful replay.

## Important behaviour and limitations
- An employee whose session is already marked stale/review-required cannot be punched automatically.
- Events outside the 48-hour replay window, events with invalid sequence/timing, or events below the server similarity threshold are rejected and retained locally for diagnostics; the local terminal blocks another punch for that employee until the directory is reprovisioned / issue is resolved.
- Events captured during a stale session are marked for administrator review and are not inserted as confirmed punch events.
- Server uses the existing session and attendance services; it does not blindly alternate IN/OUT.
- Terminal currently authenticates with an existing AtendEase terminal/admin user token. Device-specific registration and revocation are still outstanding.
- No physical Android test, Gradle build result, API integration test, or Python/Android model parity test has been verified in this environment.

## Required before production use
1. Run backend tests and deploy the additive receipt table migration safely.
2. Verify Android Gradle build and test on the actual Android terminal phone.
3. Validate local recognition, airplane-mode punches, reconnect replay, duplicate retries, clock drift, cooldown and stale-session review with test employees.
4. Add device registration/revocation and operational monitoring.
5. Review rejected/review-required queue items in the admin dashboard.

Keep the existing PWA as the production attendance terminal until these validations pass. Do not rely on this Android preview for payroll yet.
