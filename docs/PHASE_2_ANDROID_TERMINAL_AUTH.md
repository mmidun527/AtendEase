# Phase 2 — Secure Android terminal login and device registration

- Android login uses the existing FastAPI `POST /api/auth/login` with `client_type=android_terminal`, device installation ID and device model.
- Only company accounts with role `terminal` can sign in through the native app.
- First successful login binds the Terminal account to one Android installation.
- A different installation is rejected until an Admin resets the device binding.
- Device-bound token claims are checked against the active registered device on every authenticated request.
- The token and installation ID are stored in Android Keystore-backed encrypted preferences.
- On app launch, the saved token is validated through `GET /api/auth/me`; expired/revoked sessions return to login.
- Sign out revokes the server session when online and clears the saved token. The installation ID remains.

## Company Admin endpoints
- `GET /api/admin/terminal-devices` — list this company's Android terminals.
- `POST /api/admin/terminal-devices/{id}/revoke` — immediately revoke a device.
- `POST /api/admin/terminal-devices/{id}/reset-binding` — allow a replacement installation to register.

These endpoints require an Admin bearer token and are tenant-scoped. The existing Admin web UI is unchanged.

## Device test checklist
1. Create/use a company Terminal account in the existing web Admin app.
2. Sign in on the Android phone; first login should register the device.
3. Force-close and reopen the app; saved session should validate automatically.
4. Try the same Terminal account on another installation; expect a device-binding rejection.
5. Revoke the device using the Admin endpoint; protected requests should be rejected.
6. Reset the binding and sign in from the replacement installation.
7. Confirm an Admin account is rejected by the Android app.
8. Confirm ordinary web/PWA login still works as before.

Employee/template download and offline attendance are not part of Phase 2.
