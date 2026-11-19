# AttendEase — Phase 16: Pending Punch Approval, Payroll-Safe Exports & UI Refresh

Current release: **Phase 16 / 0.16.0**.

Phase 13, Phase 14 and Phase 15 sections below are retained as historical release notes.

Phase 5 builds on Phase 4. It applies the overtime rounding rule found in the company's `JUNE-2026 PUNCH (Completed)` workbook and adds a monthly report screen plus Excel export.

## Main workflow

1. Register employees and enroll faces.
2. Employees are recognized at the office Android phone.
3. The Phase 16 terminal continuously samples the live camera while the terminal page remains active, detects face presence, verifies one employee over consecutive frames, and automatically records IN or OUT from persistent session state.
4. The backend validates the employee session, one-time recognition proof, per-employee cooldown and stale-session state before recording India-local timestamps.
5. Daily calculations use the employee's first IN to select the shift target.
6. Monthly Reports shows employee-wise attendance and overtime totals.
7. Export Excel creates a workbook with Monthly Summary, Daily Details and Punch Log sheets.

## Attendance and overtime calculation rules

- The workbook provides four IN/OUT session slots per employee per date.
- Each IN/OUT pair is calculated separately, including overnight pairs.
- Total daily hours are the sum of the session durations.
- If the first IN is at or after 7:00 PM, required shift duration is 7 hours.
- Otherwise, required shift duration is 8 hours.
- Extra time is `max(0, total worked minutes - required shift minutes)`.
- OT is calculated per day using the workbook's formula:

```excel
=IF(HOUR(S8)=0,0,HOUR(S8)+IF(MINUTE(S8)>=30,0.5,0))
```

Equivalent logic for nonnegative extra minutes:
- Less than 60 extra minutes: 0 OT.
- One or more full hours: retain whole hours.
- Add another 0.5 hour if the remaining minutes are 30 or more.
- Monthly OT is the sum of daily OT values, not a fresh rounding of monthly extra time.
- The workbook summary counts days with any positive extra time separately from OT hours.

Examples:
| Extra time | OT |
|---:|---:|
| 0:45 | 0 |
| 1:20 | 1.0 |
| 1:30 | 1.5 |
| 1:59 | 1.5 |
| 2:20 | 2.0 |
| 2:30 | 2.5 |

The workbook also uses a green fill on some serial-number cells. This is treated as a manual validation marker, not an attendance rule.

## Important interpretation limits

- The workbook's green highlights do not define how attendance should be calculated.
- The workbook does not establish a reliable holiday, weekly-off or scheduled-working-day calendar. Therefore, a day without punches is reported as **No punch**, not automatically as absent.
- This phase does not infer lateness, half-days, paid leave or payroll deductions.
- Incomplete IN/OUT sessions are counted as incomplete and are not added to completed working minutes.
- The reference workbook has four daily IN/OUT slots. The application currently supports repeated sequential punch pairs; the report shows the first four pairs as separate columns in Excel.
- The exact OT formula is applied to positive extra time. Negative extra time is clamped to zero for safety rather than passing a negative Excel time value to `HOUR()`.

## Run on Windows

Backend terminal:
```powershell
cd backend
.\.venv\Scripts\Activate.ps1
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

Frontend terminal:
```powershell
cd frontend
npm install
npm run dev
```

Open http://localhost:5173

## Phase 5 endpoints

- `GET /api/reports/monthly?year=2026&month=6` — employee monthly summaries and daily details.
- `GET /api/reports/monthly/export?year=2026&month=6` — Excel workbook download.
- Phase 4 punch endpoints remain available:
  - `GET /api/attendance/status/{employee_id}`
  - `POST /api/attendance/punch`
  - `GET /api/attendance/day?work_date=YYYY-MM-DD`
  - `GET /api/attendance/events?work_date=YYYY-MM-DD`

API documentation: http://127.0.0.1:8000/docs

## Excel export worksheets

1. **Monthly Summary** — employee, department, days present, days with extra time, incomplete days, total worked hours and total OT hours.
2. **Daily Details** — each day with attendance punches, session pairs, worked hours, required hours, extra minutes and Excel-rule OT.
3. **Punch Log** — timestamped IN/OUT events, source and recognition match score.

## Dependencies

`openpyxl` has been added to `backend/requirements.txt` for `.xlsx` report generation. Install updated requirements if upgrading an existing environment:

```powershell
pip install -r requirements.txt
```

## Database compatibility

No new database table is required for Phase 5. Existing Phase 4 punch events are used to calculate the monthly reports. Back up the database before upgrading. Use Alembic migrations before production.

## Security limitations — not production-ready

- Admin login/authorization is not yet implemented. Do not expose the API publicly.
- There is no liveness / anti-spoofing; a photo or replay may fool face recognition.
- Use HTTPS for Android camera access and protect the database, face embeddings and enrollment images.
- Add device registration, rate limiting, audit review, backup/restore, data-retention/deletion controls and employee notice/authorization before workplace deployment.
- Validate false-accept and false-reject rates with the actual phone, camera placement, lighting and employee population.
- A face similarity score is not a probability of identity.

## Next development steps

- Admin corrections with mandatory reason and audit trail.
- Holiday/weekly-off calendar and scheduled working days.
- Configurable shift assignment, grace period and late-entry rules.
- Half-day and leave policy, after confirming company rules.
- Admin authentication, roles and trusted device registration.
- Liveness / anti-spoofing assessment.


# Phase 6 — Administrator, Corrections, Audit & Calendar

Phase 6 builds on the Phase 5 monthly reporting system.

## New features

- Administrator sign-in using expiring signed bearer tokens.
- Password hashing with PBKDF2-HMAC-SHA256 and per-user random salt.
- Role support: `admin` and `supervisor` in the historical Phase 6 implementation; Phase 11 replaces the active roles with `admin` and `terminal`.
- Attendance event correction (IN/OUT type or local timestamp) requires a reason.
- Audit log stores actor, action, record, reason and before/after details for employee creation/updates, punch corrections and calendar changes.
- Calendar entries support `holiday`, `weekly_off`, and `company_closed`.
- Admin UI includes calendar management, recent audit history, and correction controls on the punch log.
- The application automatically adds the new `details` column to an existing Phase 5 `audit_logs` table at startup. New calendar table is created by SQLAlchemy.

## First-time setup

Back up the Phase 5 database first. Configure a strong signing secret in `backend/.env` (the app loads environment variables through the runtime setup; ensure the variable is present before starting the backend):

```powershell
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Set the generated value as:

```text
ATTENDEASE_TOKEN_SECRET=your-generated-random-value
ATTENDEASE_TOKEN_TTL_HOURS=8
```

Create the first account in the web app using **Register company**. The first account must use the Admin role. After signing in, an Admin can create further Admin and Terminal accounts in Settings. Passwords must be at least 12 characters and are stored as salted PBKDF2 hashes.

Backend:

```powershell
cd backend
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

Frontend:

```powershell
cd frontend
npm install
npm run dev
```

Sign in at `http://localhost:5173`. The bearer token is held in browser `sessionStorage` and expires after the configured number of hours. Sign out to clear the current browser session.

## Phase 6 API endpoints

- `POST /api/auth/login` — Admin or Terminal login.
- `GET /api/auth/me` — validate current token.
- `PATCH /api/admin/attendance/events/{event_id}` — correct a punch with a mandatory reason.
- `GET /api/admin/audit?limit=200` — inspect audit history.
- `GET /api/admin/calendar?year=2026&month=6` — view calendar entries.
- `POST /api/admin/calendar` — add holiday/weekly-off/company-closed date (admin role).
- `DELETE /api/admin/calendar/{calendar_id}` — remove calendar entry (admin role).

Existing administrative endpoints for employees, departments, attendance views and reports now require an Authorization bearer token. Face recognition and the employee punch submission endpoints remain available to the attendance terminal flow; protect the terminal with HTTPS and device controls before deployment.

## Policy and deployment limits

- Calendar dates are stored and displayed, but do not yet automatically change absence classification, shift targets, OT, or payroll. Confirm company policy before linking these.
- Late arrival, half-day, leave and salary deduction rules are not guessed or added in this phase.
- Corrections modify the punch event in place, while the audit record preserves the previous and updated values and the administrator's reason.
- This is a first admin-security layer, not a production security audit. Add login throttling, CSRF strategy appropriate to the deployment, secure cookie/token handling, device registration, HTTPS, database backup, retention policy and migration management before public deployment.
- Do not expose the development server on the public internet.


# Phase 7 — Calendar-Integrated Attendance & Payroll-Ready Summary

Phase 7 connects the existing company calendar entries to attendance and monthly summaries.

## Calendar rules

- An explicitly recorded `holiday`, `weekly_off`, or `company_closed` date is treated as a non-scheduled date.
- An unmarked date is treated as a scheduled workday.
- Weekdays are **not** automatically interpreted as weekly offs. Add the company's actual off dates in Settings → Calendar & audit trail.
- A scheduled date with no punch is classified as `absent`.
- A non-scheduled date with no punch retains its calendar type (`holiday`, `weekly_off`, or `company_closed`) and is excluded from absence counts.
- Attendance punches on a non-scheduled date are counted as `worked_on_off_day`; no special holiday-pay multiplier or alternate overtime policy is inferred.
- The existing configured daily overtime rounding rule remains unchanged.

## Payroll-ready monthly fields

Each employee's monthly summary now includes:
- Scheduled workdays
- Days present (a day with a recorded IN/OUT session)
- Absence days (scheduled dates without punches)
- Calendar off days
- Worked-on-off days
- Days with extra time and incomplete sessions
- Total worked hours, extra minutes and daily-rounded OT hours

The Excel export's **Daily Details** sheet now includes dates without punches, calendar type and calendar note. This makes the report useful for attendance review and payroll preparation, but it is not a wage/payroll calculation: salary rates, leave credits, half-days, late deductions and holiday OT multipliers have not been configured.

## Verification

Calendar-aware monthly aggregation is covered by tests for:
- An unmarked no-punch date classified as a scheduled absence.
- An explicit weekly-off date excluded from absence counts.
- Monthly scheduled, present, absent and calendar-off totals.
- Preservation of the overtime rounding tests.

Before production, configure the actual weekly-off schedule and verify month totals against the company's approved attendance workbook.


# Phase 11 — Punch-Only Export, Night-Shift Qualification & Testing

Phase 11 updates the monthly Excel export and attendance calculations, and adds a temporary administrator-only testing workspace.

## Phase 10 changes

- **Daily Details export:** includes only employee/date rows with at least one recorded punch. It no longer creates a row for every calendar date for every employee. Monthly Summary continues to include scheduled, absent and calendar-off totals.
- **Night-shift qualification:** the 7-hour requirement applies only when one completed, continuous IN/OUT session covers the entire local-time interval from 01:30 through 08:30 on the attendance date. If the session starts after 01:30, ends before 08:30, is incomplete, or does not cover that interval, the requirement is 8 hours.
- **Testing page:** administrator-only page for manually creating IN/OUT events for any employee and selected date/time. Test events use source `testing`, appear in reports like normal punches, and can be listed/deleted from the Testing page. Deletion is limited to events created by this testing tool and is audit logged.
- **Version at Phase 10:** backend app version was `0.10.0`. The current Phase 11 release is `0.11.0`.

## Phase 10 API endpoints

- `GET /api/admin/testing/punches?year=2026&month=11` — list test punches for a month (admin only).
- `POST /api/admin/testing/punches` — create a test punch with `employee_id`, `event_type` (`IN` or `OUT`) and `occurred_at` (local date/time).
- `DELETE /api/admin/testing/punches/{event_id}` — delete a test punch created by the Testing page only.

Testing page safety: test punches affect attendance totals and Excel exports. Delete test events after validation. Never use the Testing page for live attendance.

## Phase 10 verification

Backend test suite at Phase 10: 9 tests passed, including tests for the exact 01:30–08:30 coverage boundary and punch-only Daily Details export. Existing overtime rounding and calendar summary tests remain passing.

Frontend build could not be verified in this environment because frontend dependencies were not installed; the dependency installation attempt timed out. Run `npm install` and `npm run build` in the `frontend` folder on the development PC before using the UI.


## Phase 11 — Editable Rules & Admin/Terminal Accounts

- Attendance rules are editable in **Settings**: standard and night shift durations, qualifying night-window start/end, whether night-window qualification is enabled, minimum extra minutes for OT, and the remaining-minute threshold for half-hour OT rounding. Changes are persisted in the database and audited.
- The first account is created from the registration page and must be an **Admin**. Registration asks for company name, username, role and password. Later accounts can be created by an authenticated Admin from Settings.
- Roles are **Admin** and **Terminal**. Admin retains management access. Terminal is limited to the Face terminal interface; recognition and punch endpoints remain available to the terminal workflow, while administrative endpoints reject Terminal tokens.
- Passwords require at least 12 characters and are stored as PBKDF2-HMAC-SHA256 hashes. Set `ATTENDEASE_TOKEN_SECRET` to a random secret of at least 32 characters before login.
- Existing databases are upgraded at startup with a `company_name` column on `admin_users` and the new `attendance_settings` table. Back up the database before upgrading.

### Phase 11 API additions
- `GET /api/auth/bootstrap-status` — tells the registration screen whether the first account can be created.
- `POST /api/auth/register` — creates the first Admin account, or creates subsequent accounts when called by an authenticated Admin.
- `GET /api/admin/settings` and `PUT /api/admin/settings` — read/update persisted shift and OT rules (Admin only).


# Phase 13 — Multi-company Workspaces, Attendance Day Boundary & Bulk Test Vectors

Current release: **Phase 13 / 0.13.0**.

## What's new
- Every tenant-owned table now carries a `company_id`. Authenticated requests are scoped to the company embedded in the signed access token; ORM queries and inserts apply the tenant boundary automatically.
- Public login always displays **Register a new company**. Public registration creates a company and its first Admin. Further Admin/Terminal accounts are created by an authenticated company Admin and remain within that company. Usernames remain globally unique for unambiguous login.
- Legacy Phase 11 databases are migrated additively: existing rows are assigned to a single legacy company (company ID 1). Back up the database before upgrading.
- Settings now includes **Attendance day starts at**. The default is 00:00. If set to 04:00, punches before 04:00 are assigned to the previous attendance date. Attendance grouping, day views, daily summaries, punch event views, and report calculations use this boundary.
- Testing includes bulk vector entry. Select an employee and paste one record per line as `YYYY-MM-DD HH:MM,IN` or `YYYY-MM-DD HH:MM,OUT`. Up to 500 records can be submitted in one batch. Events remain marked as `testing` and removable from the test-punch list.

## Multi-company notes
- Company data is isolated for employees, departments, punches, attendance, calendars, settings, audit entries, face templates and grants.
- Usernames and employee codes are currently globally unique identifiers; use distinct values across companies.
- This is an application-level tenant scope, not a replacement for database-level row-level security. Keep the database private and do not expose it directly to clients.

## Phase 13 validation
- Backend suite: 13 tests passed.
- Added tests for company query isolation, duplicate department names across companies, and the configurable attendance-day boundary.
- API integration smoke test created two companies, created same-named departments in both, and confirmed each company sees only its own department.
- Frontend production build was not verified because npm dependency installation timed out in the build environment. Run `npm install` and `npm run build` from `frontend` before deployment.


## Phase 13 updates

- Absence totals count scheduled workdays only through the current India-local date; future scheduled dates in the selected month are excluded.
- Monthly summaries include days present excluding short-hours days.
- Short-hours days show a negative Extra Minutes value and are highlighted in the Daily Details Excel sheet.
- The company workspace name is displayed in the signed-in application header.
- Added a separate, read-only developer operations API and dashboard for cross-company counts.

### Developer access configuration

For security, the developer password is not embedded in source code. Configure `ATTENDEASE_DEVELOPER_USERNAME=Midun` and `ATTENDEASE_DEVELOPER_PASSWORD` as deployment secrets, alongside the existing `ATTENDEASE_TOKEN_SECRET`. Do not commit the password or `.env` file. The developer dashboard is available through the separate Developer sign in option.


# Phase 14 — Developer Console & SaaS Operations

Current release: **Phase 14 / 0.14.0**.

- Developer dashboard: cross-company counts for accounts, employees, punch events and enrollment storage.
- Company management: rename, activate and suspend tenant workspaces.
- Subscription plans: Starter, Growth and Business plans are seeded automatically; developers can create, enable and disable plans.
- Plan assignment applies employee, administrator and face-enrollment storage limits.
- Usage statistics include active employees, accounts, administrators, punch volume and enrollment-image storage.
- System monitoring reports database availability, database engine, Python runtime, app version, disk capacity and face-model presence.
- Developer audit logs record successful/failed developer sign-ins and company/plan changes. Passwords are never stored in audit entries.
- Suspended companies and expired subscriptions are denied at login and in authenticated tenant requests. Employee creation, Admin account creation and face-enrollment uploads enforce assigned limits.

## Phase 14 deployment notes

Keep `ATTENDEASE_DEVELOPER_USERNAME`, `ATTENDEASE_DEVELOPER_PASSWORD` and `ATTENDEASE_TOKEN_SECRET` in Render environment secrets. Do not commit credentials. Rotate the developer credential exposed in an earlier screenshot before production deployment. Back up PostgreSQL before deploying the additive schema migration.

Plan prices are administration metadata only. Payment collection, invoices, renewals and provider webhooks are not included. Subscription expiry is a manually managed timestamp. The system view is a basic health check, not a full APM or alerting service. Configure edge/shared rate limiting before offering public signups.


# Phase 15 — Touchless Face Attendance & Smart Session Management

Current release: **Phase 15 / 0.15.0**.

## Touchless terminal

- The terminal starts the camera automatically when its page opens. It does not need the employee to press Scan or Mark IN/OUT.
- The browser first checks a small, low-resolution preview locally for motion. It uploads a reduced-size sample for the lighter YuNet presence check only after movement or a periodic 5-second idle refresh. SFace identity matching is requested only when exactly one face is visible.
- A match must remain consistent over the company-configured stability duration and number of consecutive identity matches.
- A short-lived one-time recognition proof is issued only for the final verification frame.
- The server derives IN or OUT from the persistent attendance session. The frontend cannot select the event type for automatic punches.
- After a successful punch (or a duplicate/stale-session rejection), that employee is locked until the camera area has been clear for the configured re-arm period. This implementation uses the conservative whole-camera-area-clear rule: another person in view also keeps the terminal locked, preventing ambiguous hand-offs.
- Voice feedback uses the browser Speech Synthesis API where available. On-screen feedback remains authoritative.

## Attendance session state

- The new company-scoped `attendance_sessions` table tracks IN/OUT session state alongside the existing `punch_events` audit/history records.
- A first valid IN creates an open session. A valid OUT closes that session.
- Phase 14 punch history is reconciled into session records the first time an employee's status is checked or their attendance is reviewed.
- The default maximum open-session duration is 20 hours. A backend monitor reconciles active employees every 60 seconds (configurable with `ATTENDEASE_SESSION_MONITOR_INTERVAL_SECONDS`, minimum 30 seconds), so an over-threshold session becomes `stale_pending_review` without waiting for the employee to return. The Admin review endpoint also reconciles on demand. The system never fabricates an OUT timestamp and blocks automatic IN/OUT punches until review.
- The Admin **Session review** page shows stale sessions and subsequent punch activity. An Admin can record a missed OUT using its actual corrected timestamp or void an erroneous IN. Both actions require a reason and create audit records; voided punches are retained, not deleted.
- Voided events are excluded from attendance calculations and monthly summaries.

## Duplicate prevention and company settings

The company Attendance & overtime rules settings now also include:

| Setting | Default | Validation |
|---|---:|---|
| Maximum open session before review | 20 hours | 1–72 hours |
| Minimum gap between successful punches | 2 minutes | 0–60 minutes |
| Face stability confirmation | 2 seconds | 1–10 seconds |
| Consistent identity frames | 3 frames | 2–10 frames |
| Face disappearance before re-arm | 3 seconds | 1–15 seconds |

The cooldown is based on the last successfully recorded, non-voided punch for that employee. Backend validation is authoritative. A fixed 2-second concurrency safety floor remains even when the configurable cooldown is set to zero. Recognition grant consumption is atomic, and an employee row lock plus the active-session database constraint protect concurrent requests.

## Phase 15 endpoints

- `POST /api/face/detect-count` — detect face count without creating identity or punch grants.
- `POST /api/face/recognize?issue_punch_token=false` — candidate identity check without issuing a punch token.
- `POST /api/face/recognize?issue_punch_token=true` — final verified identity and short-lived one-time proof.
- `POST /api/attendance/auto-punch` — backend selects IN or OUT from the active session.
- `GET /api/terminal/config` — touchless terminal configuration for the signed-in company.
- `GET /api/admin/attendance/sessions/review` — list and reconcile stale open sessions.
- `POST /api/admin/attendance/sessions/{session_id}/resolve` — resolve a stale session by corrected OUT or voiding its IN with a reason.

Existing `/api/attendance/punch` remains for compatibility, but its requested event type is checked against server session state.

## Android and biometric limitations

- The terminal must stay open in the foreground. Browser camera access can pause when Android sleeps the screen, the tab is backgrounded, browser memory is reclaimed, or the device restarts. The page requests a Screen Wake Lock when supported, but that is not a guarantee.
- Use an Android kiosk configuration, disable battery optimisation for the browser/kiosk app where appropriate, keep the phone powered, and test reconnect/restart behaviour on the actual device.
- Voice prompts depend on browser audio permissions and autoplay policies; visual feedback is always shown.
- YuNet/SFace is face detection and similarity matching, not proof of liveness. Phase 15 does not include a validated presentation-attack/liveness detector. A photograph or replay may still fool face matching; do not claim spoof protection.
- This release has not yet been validated with real production camera placement, lighting, employee flows, or biometric presentation-attack testing. Test in a controlled environment before using for payroll.

## Phase 15 database migration and validation

- Startup performs additive migrations for the new company attendance settings and void metadata; SQLAlchemy creates the new `attendance_sessions` table.
- Back up PostgreSQL before deploying. Confirm that the Render service uses the expected database and that its storage volume is configured independently of the temporary `/tmp` directory.
- Run backend tests and the frontend production build from CI before merging. Do not merge/deploy without review.


# Phase 16 — Pending Punch Approval, Payroll-Safe Extra Minutes & UI Refresh

Current release: **Phase 16 / 0.16.0**.

## Excel extra-minute rules

- **Daily Details:** when an employee has an open/incomplete session, Extra Minutes is shown as zero. Once the day has only closed sessions, Extra Minutes shows the signed difference: negative for short hours, positive for time above the daily requirement.
- **Monthly Summary:** Total Extra Minutes is the sum of positive daily extra minutes only. Negative short-hour deficits and incomplete/open sessions do not reduce the monthly positive-extra total.
- The open-session rule is applied in the shared attendance calculation service, so the daily UI, persisted daily calculation and Excel export use the same value.

## Pending punch when an old session is still open

- When a touchless face scan is accepted while the employee has a stale open session, the backend stores a **Pending Attendance Punch** with the exact India-local server capture timestamp, employee, confidence, related stale session and consumed recognition-grant reference.
- No IN or OUT punch event is created until an Admin approves the pending scan.
- The terminal tells the employee that their punch was captured and is waiting for Admin approval. The terminal remains locked until the camera re-arm condition is satisfied.
- Admin has two resolution choices:
  1. **Enter the previous session's missing OUT time.** The system creates the previous day's OUT using the Admin-entered time, closes that session, and converts the saved scan at its original captured timestamp into the next session's IN.
  2. **Use the captured scan as the previous session's OUT.** The system creates the previous session's OUT at the exact saved scan timestamp and does not create a new IN.
- Both actions require an audit reason, preserve the captured time, update session links, and refresh the affected attendance dates.
- Duplicate pending approvals are blocked per employee. A consumed recognition proof cannot be reused.

## Admin workflow and interface

- Pending scans appear in **Pending Punch Review** with employee, original IN, exact captured time and session age.
- Both decisions use in-app modal forms; no browser prompt/confirm/alert is used for user input or destructive action.
- Employee editing, attendance time correction, company management dialogs, calendar removal and Testing punch removal also use in-app forms/dialogs.
- The entire workspace has refreshed visual tokens, navigation, cards, tables, buttons, inputs and modals.
- Active UI labels, backend API version, frontend package version and CI workflow are updated to Phase 16.

## Phase 16 API and validation

- `GET /api/admin/attendance/pending-punches` — list captured touchless punches awaiting Admin approval.
- `POST /api/admin/attendance/pending-punches/{pending_punch_id}/resolve` — apply one of the two Admin decisions with mandatory reason.
- Startup creates the new company-scoped pending-punch table through SQLAlchemy metadata. Back up PostgreSQL before deployment.
- Phase 16 CI runs the full backend regression suite and frontend production build.

## Phase 16 — report views and terminal controls

- Monthly Reports inside the application now has three tabs matching the Excel workbook: **Monthly Summary**, **Daily Details**, and **Punch Log**.
- Daily Details shows the same activity rows and fields as Excel: date, employee, department, calendar classification/note, first IN, last OUT, the first four IN/OUT sessions, worked hours, required hours, signed Extra Minutes, OT and status.
- Punch Log shows employee-grouped events, event timestamps, match score, source and whether a record is valid or voided.
- Monthly Summary includes every Excel summary field, including Total Extra Minutes. That value is the sum of positive daily Extra Minutes only.
- Admin Settings includes **Require manual Scan button on Face Terminal**, enabled by default. When enabled, the camera preview stays on but recognition and punch processing begin only after the employee taps Scan employee. When disabled, the existing automatic walk-up scan mode is restored.
- Face Terminal has an optional **Enter full screen mode** button. The original terminal layout remains unchanged outside that mode. Full-screen mode expands the live camera over the phone viewport and leaves a bottom panel for status, message, scan control (when enabled) and exit.
- Existing company attendance settings are upgraded additively with `manual_scan_button_enabled BOOLEAN NOT NULL DEFAULT TRUE`, so current companies default to the manual scan button being enabled.
