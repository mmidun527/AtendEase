# Phase 27 — Critical & High-Priority Audit Report

**Branch:** `phase-27-audit-completion`  
**Audit baseline:** `main` after the initial Phase 27 tenant insert fix  
**Scope:** Multi-tenant isolation, developer tenant context, admin testing punches, authentication/authorization endpoint coverage, face enrollment access, registration, attendance, reports, file storage, and frontend/API contracts.

## Executive summary

Three verified High-priority tenant-isolation/context defects have been addressed in this implementation branch. The first, scoped tenant inserts retaining a legacy company ID default, was implemented in the initial Phase 27 PR. This continuation hardens admin testing endpoints against foreign-company access and restores tenant context if developer-company lookup fails.

The review also confirmed that the majority of application routes have explicit authentication dependencies. Public registration is the intentionally unauthenticated route and includes its own token-based handling for account creation within an existing company.

## Findings

### H-01 — Scoped inserts can retain the legacy company ID

- **Severity:** High
- **Area:** Tenant integrity
- **File:** `backend/app/models.py`
- **Root cause:** New tenant rows could retain a legacy model default instead of the current scope.
- **Fix:** Active tenant ID is assigned authoritatively to all new tenant-model rows when a scoped session is active.
- **Regression:** `test_scoped_session_overrides_legacy_company_id_default_on_new_tenant_rows`

### H-02 — Admin testing-punch endpoints did not explicitly enforce company ownership

- **Severity:** High
- **Area:** Tenant isolation / test attendance data
- **File:** `backend/app/main.py`
- **Root cause:** Admin Testing routes relied on ORM scope and used identity lookups / event queries without explicit company ownership predicates.
- **Impact:** In identity-map/session edge cases or future scope changes, testing-punch endpoints could operate on an employee/event outside the authenticated administrator's company. Testing data is particularly sensitive because it can affect derived sessions and daily attendance summaries.
- **Fix:** Added explicit `company_id == user.company_id` predicates to listing, single and bulk punch creation employee lookups, and deletion event/employee lookups.
- **Regression:** `test_admin_testing_punch_endpoints_cannot_access_foreign_company_records` verifies listing excludes another company, creation for a foreign employee returns 404, and foreign testing punch deletion returns 404 while the record remains.

### H-03 — Developer test-company lookup failure could leave ORM tenant scope removed

- **Severity:** High
- **Area:** Tenant-context isolation / developer testing
- **File:** `backend/app/main.py`
- **Root cause:** `_developer_test_company` removed the current tenant scope, then raised 404 before returning. The caller's try/finally begins only after the helper returns, so the previous scope was not restored on lookup failure.
- **Impact:** A reused SQLAlchemy session could remain unscoped after a failed developer-company lookup, potentially making subsequent ORM reads unscoped.
- **Fix:** The helper now restores the previous company scope on every exception before re-raising.
- **Regression:** `test_developer_test_company_restores_previous_scope_when_company_not_found` checks that an invalid company lookup returns 404 and the previous scope is preserved.

## Files changed in this continuation

- `backend/app/main.py` — explicit company ownership predicates for admin Testing endpoints and tenant-scope restoration on failed developer test-company lookup.
- `backend/tests/test_phase25_attendance_rules.py` — two regression tests for foreign-company Testing access and scope restoration.
- `docs/phase27-audit-report.md` — updated audit report.

The initial Phase 27 tenant insert fix is already present on `main` from the earlier PR.

## Validation status

Tests have **not been executed from this tool environment**. The new regression tests have been added but require CI execution to confirm. No tests are marked passed without an actual run.

## Areas reviewed and remaining verification

- Authentication/token validation and role dependencies: reviewed; no additional verified Critical/High finding documented in this continuation.
- Company suspension/subscription handling: existing admin authentication checks reviewed.
- Developer endpoints: reviewed for token role and tenant context; the identified helper failure-path scope defect was fixed.
- Face enrollment and private storage: upload validation, re-encoding, storage-limit checks, replacement cleanup, and admin authorization reviewed; no additional Critical/High finding verified in this pass.
- Attendance/reporting and frontend/API contracts: reviewed at a code-inspection level; CI and API-level tests are still needed.
- Medium/Low issues and broader manual/penetration testing are outside the implementation scope of these fixes and should be tracked before production rollout.

## Before real-company testing

1. CI must pass, including the new regression tests and all existing attendance regressions.
2. Test API-level isolation with two separate company-admin tokens across employees, departments, attendance, exports, face enrollment, and settings.
3. Confirm production token secrets and developer credentials are strong, private, and correctly configured.
4. Verify biometric storage persistence, access controls, backup, and deletion/retention behavior.
5. Review remaining Medium/Low risks and complete a controlled two-company pilot.
