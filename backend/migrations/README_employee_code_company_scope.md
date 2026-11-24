# Employee code uniqueness migration

This migration changes employee-code uniqueness from global to company-scoped.
It does not alter employee IDs, codes, departments, attendance rows, or company
records.

## Required rollout

1. Schedule a maintenance window and pause employee creation/import writes.
2. Take a PostgreSQL backup and verify that the backup is restorable.
3. Set `DATABASE_URL` to the intended PostgreSQL database.
4. Run the read-only preflight:

   ```bash
   cd backend
   python migrations/employee_code_company_unique.py
   ```

5. Review the reported schema, employee count, old index state, and duplicate
   groups. If any duplicate (company_id, employee_code) pair is reported, stop
   and resolve it manually. The script never deletes or renumbers employees.
6. After confirming the backup, apply the migration:

   ```bash
   python migrations/employee_code_company_unique.py --apply --backup-confirmed
   ```

7. Verify the report shows the old global index absent and
   `uq_employee_company_code` present.
8. Deploy/restart the updated application, then verify employee creation and
   import in two separate test companies before reopening normal writes.

## What the migration does

- Requires PostgreSQL and checks that `employees.company_id` and
  `employees.employee_code` exist.
- Refuses to proceed if `company_id` is nullable or has missing values.
- Checks for duplicate codes within each company and stops if any are found.
- Acquires a `SHARE ROW EXCLUSIVE` lock before the final duplicate check so a
  concurrent insert cannot slip between the preflight and constraint creation.
- Adds `UNIQUE (company_id, employee_code)` under the name
  `uq_employee_company_code`.
- Removes the old `ix_employees_employee_code` global unique index/constraint.
- Verifies the final schema before committing.

The migration is transactional. If any DDL or verification step fails, the
transaction is rolled back. Re-running after a successful application is
safe and reports that the migration is already applied.

## Rollback

This is not safely reversible by recreating global uniqueness: different
companies may legitimately have identical employee codes after the migration.
If application rollback is required, keep the composite constraint and use a
compatible application version. Restoring the pre-migration database backup is
the recovery option if a full database rollback is required.
