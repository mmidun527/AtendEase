# AtendEase browser and mobile push notifications

## Configure VAPID keys

Web Push delivery requires one VAPID key pair for the AtendEase backend.

From the `backend` directory, run:

```bash
python generate_vapid_keys.py
```

Copy the three printed values into the backend service environment (Render):

- `ATTENDEASE_VAPID_PUBLIC_KEY`
- `ATTENDEASE_VAPID_PRIVATE_KEY`
- `ATTENDEASE_VAPID_SUBJECT`

The private key is printed with escaped newline characters so it can be stored as one environment-variable value. Keep it only in the backend environment. Never put the private key in the frontend, repository, or a public issue. The public key is returned to the authenticated frontend when it loads notification settings.

Use the same key pair for all backend instances. If the VAPID key pair is rotated, existing browser subscriptions must be renewed by users.

## Enable notifications

1. Deploy the backend with the VAPID environment variables.
2. Open AtendEase using HTTPS (localhost is allowed for local development).
3. Sign in with the company Admin account.
4. Open Settings and choose **Enable notifications**.
5. Allow the browser notification permission.

Each Admin account must enable notifications on each browser/device where they want to receive alerts. Disabling removes only that device's subscription.

## Supported delivery

The service worker displays push notifications while the PWA/browser is open, backgrounded, or closed, subject to browser/OS support and notification permission. Android Chrome with the installed PWA and current desktop Chrome/Edge are supported targets. iOS/iPadOS web push requires a supported OS version and an installed Home Screen web app; ordinary browser tabs may not receive background push.

## Current event triggers

- Employee created
- Employee details updated
- Attendance punch awaiting administrator review
- Stale attendance session requiring administrator review
- Administrator account sign-in (security activity)
- Developer-issued company system update

Notification event records are scoped to the company and recipient account, ready for the notification history interface in the next phase.

## Notification history retention and timestamps

- Each signed-in company Admin retains the newest 50 notification events in their own history.
- When a new event is created, older events beyond that per-Admin limit are deleted. The history endpoint also prunes older records when an existing account opens the page, so the limit is enforced for previously accumulated history.
- Read and unread notifications are treated equally for retention; reading a notification does not protect it from eventually aging out of the newest 50.
- Notification timestamps are stored as UTC in the database and returned by the history API with an explicit `Z` UTC marker. The frontend converts these instants to India Standard Time for display.
- Retention is per company and recipient account. It does not affect push subscriptions, attendance records, audit logs, or notification delivery triggers.
