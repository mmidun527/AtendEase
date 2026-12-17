# Android terminal implementation status

## Phase 1 — Local face inference
- CameraX ImageAnalysis connected to OpenCV YuNet/SFace.
- Upright BGR conversion, normalized 128-value embedding validation and inference status/timing.
- Tested on the company Android phone.

## Phase 2 — Secure Android terminal login
- Native Android login through existing FastAPI authentication.
- Terminal role only; one registered Android installation per Terminal account.
- Device-bound token validation, encrypted credential storage, saved-session validation and server logout.
- Company-scoped Admin APIs list, revoke and reset device registrations.
- Tested successfully by the project owner.

## Phase 3 — Download and securely store employee data
- Backend offline bundle includes active company employees, department metadata, compatible face embeddings, full attendance settings and active shift rules.
- No enrollment photos are exposed.
- Payload includes schema/model versions, record counts and SHA-256 checksum.
- Android downloads with the authenticated Terminal session and validates company isolation, model version, employee/template relationships, 128-value finite vectors and checksum.
- Bundle is encrypted at rest with AES-256-GCM using a non-exportable Android Keystore key.
- Atomic replacement preserves the last valid bundle if refresh fails.
- UI displays downloaded employee/template counts and last refresh timestamp.
- Encrypted directory is retained on sign-out for later offline attendance.

## Remaining
1. Phase 4: local employee matching, IN/OUT decisions and durable offline punch queue.
2. Phase 5: authenticated idempotent synchronization and server reconciliation.
3. Phase 6: Admin Dashboard reporting integration.
4. Phase 7: full device, multi-company and production release testing.

Phase 3 does not perform employee recognition or create attendance punches. Keep using the existing web terminal for production attendance.
