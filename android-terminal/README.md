# AtendEase Android Terminal

Native Android terminal app for local-first attendance.

## Implemented
- CameraX with local YuNet/SFace face inference.
- Secure company Terminal-account login using the existing FastAPI backend.
- One registered Android installation per Terminal account.
- Device-bound token validation and encrypted token/device ID storage using Android Keystore-backed preferences.
- Saved-session validation at launch and server logout.

## Backend
The Android client currently uses `https://atendease-api.onrender.com` in `TerminalApi.kt`. Update this constant if the Render API URL changes.

Create a Terminal account in the existing company Admin web app, then sign in with that account on Android. Admin accounts cannot sign in to the native terminal. First login registers the installation; another phone cannot reuse that account until the Admin resets the binding.

## Admin API
- `GET /api/admin/terminal-devices`
- `POST /api/admin/terminal-devices/{id}/revoke`
- `POST /api/admin/terminal-devices/{id}/reset-binding`

These endpoints require a company Admin bearer token. No existing Admin UI or PWA login behavior is changed.

## Limitations
Phase 2 does not download employee templates, identify employees, create attendance punches or synchronize offline events. Continue using the existing web terminal for production attendance until the remaining phases are complete.
