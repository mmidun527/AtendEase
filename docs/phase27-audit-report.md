# Phase 27 — Critical & High-Priority Audit Report

**Branch:** `phase-27-critical-high-audit-fixes`  
**Audit baseline:** `main` at branch creation  
**Scope:** Authentication/token validation, tenant scoping, developer endpoints, registration, face enrollment/recognition storage, attendance APIs, file handling, and existing frontend/backend contracts.

## Summary

One verified High-priority tenant-data-integrity defect was identified and fixed. The active SQLAlchemy tenant scope was not authoritative for inserts: tenant models have a legacy `company_id` default of `1`, and the `before_flush` listener only assigned the active tenant when `company_id` was `None`. A new tenant row could therefore retain the model default rather than the request's company context.

## Finding H-01 — Scoped inserts can retain the legacy company ID

- **Severity:** High
- **Area:** Multi-tenant isolation / data integrity
- **Affected file:** `backend/app/models.py`
- **Root cause:** The `before_flush` hook assigned `session.info["company_id"]` only when a new tenant model's `company_id` was `None`. The TenantMixin provides a legacy default of `1`, so the condition did not reliably override it.
- **Impact:** In scoped sessions, newly created tenant records could be attributed to company 1 instead of the authenticated company. This can lead to cross-tenant data misattribution and may bypass the intended tenant isolation assumptions for subsequent operations.
- **Fix:** When a tenant scope is present, the `before_flush` hook now sets the company ID on every new tenant model to the active scope. This makes the authenticated/developer-selected tenant context authoritative for new rows.
- **Regression test:** Added `test_scoped_session_overrides_legacy_company_id_default_on_new_tenant_rows` in `backend/tests/test_phase25_attendance_rules.py`. It verifies company assignment and that scoped queries cannot see the row from another tenant.

## Files changed

- `backend/app/models.py` — active tenant scope overrides legacy defaults for new tenant rows.
- `backend/tests/test_phase25_attendance_rules.py` — tenant-insert regression test.
- `docs/phase27-audit-report.md` — this audit report.

## Validation status

Tests have **not yet been executed in this environment**. CI validation is required after the branch is pushed. The regression test is added but must be confirmed by the test workflow.

## Findings not verified as Critical/High

No additional Critical/High findings are documented at this point. This is not a claim that the entire application has been penetration-tested or that all security risks are eliminated. Medium/Low observations and further manual testing may still be warranted, particularly around biometric retention/deletion, token lifecycle, operational configuration, and production monitoring.

## Before real-company testing

- Confirm CI runs and the tenant insert regression test passes.
- Validate cross-company reads and writes through API-level tests for each resource family.
- Confirm production token secret and developer credentials are configured securely.
- Confirm face enrollment storage is private and persistent, and validate backup/deletion/retention policy.
- Review Medium/Low findings and perform a controlled test with two separate company accounts.
