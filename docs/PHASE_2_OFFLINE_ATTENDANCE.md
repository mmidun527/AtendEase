# Phase 2 — Offline Attendance (Draft implementation)

## Implemented in this branch
- IndexedDB schema for pending punch records and device metadata.
- Validation of company ID, employee ID, IN/OUT type and device timestamp.
- Unique punch IDs, original device timestamp, creation timestamp, pending status and optional clock offset.
- Company-scoped APIs to list and count pending punches.
- Storage availability check and unit tests for record construction.

## Not yet implemented
- Browser-side YuNet/SFace inference and parity validation with the Python OpenCV backend.
- Offline employee directory and face-template provisioning.
- Face-terminal integration, existing cooldown/re-arm rules and offline camera state machine.
- Android PWA cold-start and camera testing.
- Phase 3 synchronization, retry/reconciliation and server idempotency endpoint.

## Data integrity and security
- Face images and embeddings are not stored by this module.
- Pending records are not transmitted automatically.
- Do not replay pending records against the current auto-punch endpoint; its one-time recognition token and session validation are not equivalent to an offline import.
- Keep the terminal online-only until local recognition and server reconciliation are implemented and verified.
- IndexedDB is origin-scoped browser storage, not encrypted storage. Production use requires restricted terminal access, device lock and a retention policy.

## Verification
Run npm test and npm run build from frontend/. Tests cover record construction and validation only. Android testing is still required for persistence across restarts, service-worker cold start, camera access and true offline operation.
