#!/usr/bin/env python3
"""Safely migrate employee_code uniqueness from global to company-scoped.

Default mode is read-only. Apply only after taking a verified PostgreSQL backup:

    cd backend
    python migrations/employee_code_company_unique.py
    python migrations/employee_code_company_unique.py --apply --backup-confirmed

The migration refuses to proceed when duplicate (company_id, employee_code)
pairs already exist. It never deletes or renumbers employee records.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from typing import Any

from sqlalchemy import create_engine, inspect, text


GLOBAL_INDEX = "ix_employees_employee_code"
COMPOSITE_CONSTRAINT = "uq_employee_company_code"


class DuplicateEmployeeCodesError(RuntimeError):
    def __init__(self, duplicates: list[dict[str, Any]]):
        self.duplicates = duplicates
        summary = "; ".join(
            f"company_id={row['company_id']}, employee_code={row['employee_code']!r}, count={row['duplicate_count']}"
            for row in duplicates
        )
        super().__init__(
            "Migration stopped: duplicate employee codes exist within the same company. "
            "Resolve these rows manually, take a fresh backup, and rerun. "
            + summary
        )


def find_duplicate_codes(connection, limit: int = 100) -> list[dict[str, Any]]:
    """Return same-company duplicate employee codes without changing data."""
    rows = connection.execute(
        text(
            """
            SELECT company_id, employee_code, COUNT(*) AS duplicate_count
            FROM employees
            GROUP BY company_id, employee_code
            HAVING COUNT(*) > 1
            ORDER BY company_id, employee_code
            LIMIT :limit
            """
        ),
        {"limit": limit},
    ).mappings().all()
    return [dict(row) for row in rows]


def assert_no_duplicate_codes(connection, limit: int = 100) -> list[dict[str, Any]]:
    """Raise with a row-level summary instead of changing duplicate employee IDs."""
    duplicates = find_duplicate_codes(connection, limit=limit)
    if duplicates:
        raise DuplicateEmployeeCodesError(duplicates)
    return duplicates


def _normalise_definition(value: str | None) -> str:
    return re.sub(r"\s+", " ", (value or "").strip()).lower()


def _postgres_indexes(connection, schema: str) -> dict[str, str]:
    rows = connection.execute(
        text(
            """
            SELECT indexname, indexdef
            FROM pg_indexes
            WHERE schemaname = :schema
              AND tablename = 'employees'
            """
        ),
        {"schema": schema},
    ).mappings().all()
    return {row["indexname"]: row["indexdef"] for row in rows}


def _postgres_constraints(connection, schema: str) -> list[dict[str, str]]:
    rows = connection.execute(
        text(
            """
            SELECT c.conname,
                   pg_get_constraintdef(c.oid) AS definition,
                   i.relname AS backing_index
            FROM pg_constraint AS c
            JOIN pg_class AS t ON t.oid = c.conrelid
            JOIN pg_namespace AS n ON n.oid = t.relnamespace
            LEFT JOIN pg_class AS i ON i.oid = c.conindid
            WHERE n.nspname = :schema
              AND t.relname = 'employees'
            """
        ),
        {"schema": schema},
    ).mappings().all()
    return [dict(row) for row in rows]


def migrate(connection, apply: bool = False) -> dict[str, Any]:
    """Inspect or migrate the current PostgreSQL schema in one transaction."""
    if connection.dialect.name != "postgresql":
        raise RuntimeError(
            "This production migration is PostgreSQL-only. No schema changes were made."
        )

    inspector = inspect(connection)
    if "employees" not in inspector.get_table_names():
        raise RuntimeError("The employees table does not exist in the current schema.")
    columns = {column["name"]: column for column in inspector.get_columns("employees")}
    missing = {"company_id", "employee_code"} - set(columns)
    if missing:
        raise RuntimeError(
            "Cannot migrate employees: required column(s) missing: "
            + ", ".join(sorted(missing))
        )
    if columns["company_id"]["nullable"]:
        null_count = connection.execute(
            text("SELECT COUNT(*) FROM employees WHERE company_id IS NULL")
        ).scalar_one()
        if null_count:
            raise RuntimeError(
                f"Cannot migrate employees: {null_count} record(s) have NULL company_id. "
                "Resolve tenant ownership manually first."
            )
        raise RuntimeError(
            "Cannot migrate employees: employees.company_id is nullable. "
            "Review the production schema before applying this migration."
        )

    schema = connection.execute(text("SELECT current_schema()")).scalar_one()
    duplicates = assert_no_duplicate_codes(connection)

    indexes = _postgres_indexes(connection, schema)
    constraints = _postgres_constraints(connection, schema)
    current_composite = next(
        (
            row for row in constraints
            if row["conname"] == COMPOSITE_CONSTRAINT
        ),
        None,
    )
    if current_composite and _normalise_definition(current_composite["definition"]) != (
        "unique (company_id, employee_code)"
    ):
        raise RuntimeError(
            f"Constraint {COMPOSITE_CONSTRAINT} exists with an unexpected definition: "
            f"{current_composite['definition']}"
        )

    composite_index_definition = indexes.get(COMPOSITE_CONSTRAINT)
    if composite_index_definition and not current_composite:
        expected = _normalise_definition(composite_index_definition)
        if "create unique index" not in expected or not re.search(
            r"\(company_id,\s*employee_code\)", expected
        ):
            raise RuntimeError(
                f"Index {COMPOSITE_CONSTRAINT} exists but is not the expected unique "
                f"(company_id, employee_code) index: {composite_index_definition}"
            )

    global_index_definition = indexes.get(GLOBAL_INDEX)
    global_constraint = next(
        (
            row for row in constraints
            if row["backing_index"] == GLOBAL_INDEX
        ),
        None,
    )
    if global_index_definition and not global_constraint:
        global_definition = _normalise_definition(global_index_definition)
        if "create unique index" not in global_definition or not re.search(
            r"\(employee_code\)", global_definition
        ):
            raise RuntimeError(
                f"Index {GLOBAL_INDEX} exists with an unexpected definition. "
                "Refusing to drop it: " + global_index_definition
            )

    report = {
        "schema": schema,
        "employee_count": connection.execute(
            text("SELECT COUNT(*) FROM employees")
        ).scalar_one(),
        "same_company_duplicate_groups": 0,
        "global_index_present": bool(global_index_definition),
        "composite_constraint_present": bool(current_composite),
        "already_migrated": bool(current_composite) and not global_index_definition,
        "applied": False,
    }
    if not apply or report["already_migrated"]:
        return report

    # Prevent a concurrent employee insert from slipping between the duplicate
    # preflight and creation of the new unique constraint.
    connection.execute(text("LOCK TABLE employees IN SHARE ROW EXCLUSIVE MODE"))

    # Recheck duplicates after taking the table lock.
    duplicates = find_duplicate_codes(connection)
    if duplicates:
        raise DuplicateEmployeeCodesError(duplicates)

    preparer = connection.dialect.identifier_preparer
    quoted_schema = preparer.quote_schema(schema)
    quoted_table = f"{quoted_schema}.{preparer.quote('employees')}"

    if not current_composite and not composite_index_definition:
        connection.execute(
            text(
                f"ALTER TABLE {quoted_table} ADD CONSTRAINT "
                f"{preparer.quote(COMPOSITE_CONSTRAINT)} "
                "UNIQUE (company_id, employee_code)"
            )
        )
    elif composite_index_definition and not current_composite:
        # An equivalent manually-created composite unique index already protects
        # inserts. Keep it; PostgreSQL enforces the same uniqueness semantics.
        pass

    # Drop the old global uniqueness only after the company-scoped protection
    # is in place. If any statement fails, the surrounding transaction rolls back.
    if global_constraint:
        connection.execute(
            text(
                f"ALTER TABLE {quoted_table} DROP CONSTRAINT "
                f"{preparer.quote(global_constraint['conname'])}"
            )
        )
    elif global_index_definition:
        connection.execute(
            text(
                f"DROP INDEX IF EXISTS {quoted_schema}.{preparer.quote(GLOBAL_INDEX)}"
            )
        )

    final_indexes = _postgres_indexes(connection, schema)
    final_constraints = _postgres_constraints(connection, schema)
    verified_constraint = next(
        (
            row for row in final_constraints
            if row["conname"] == COMPOSITE_CONSTRAINT
            and _normalise_definition(row["definition"]) == "unique (company_id, employee_code)"
        ),
        None,
    )
    verified_equivalent_index = final_indexes.get(COMPOSITE_CONSTRAINT)
    if not verified_constraint and not (
        verified_equivalent_index
        and "create unique index" in _normalise_definition(verified_equivalent_index)
        and re.search(r"\(company_id,\s*employee_code\)", _normalise_definition(verified_equivalent_index))
    ):
        raise RuntimeError("Post-migration verification failed: company-scoped uniqueness is missing.")
    if GLOBAL_INDEX in final_indexes:
        raise RuntimeError("Post-migration verification failed: the old global index still exists.")

    report.update(
        {
            "global_index_present": False,
            "composite_constraint_present": bool(verified_constraint or verified_equivalent_index),
            "already_migrated": True,
            "applied": True,
        }
    )
    return report


def _database_url() -> str:
    url = os.getenv("DATABASE_URL", "").strip()
    if not url:
        raise RuntimeError("DATABASE_URL is required; no database changes were made.")
    if url.startswith("postgres://"):
        url = url.replace("postgres://", "postgresql+psycopg://", 1)
    elif url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    return url


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Apply the migration. Without this flag the command is read-only.",
    )
    parser.add_argument(
        "--backup-confirmed",
        action="store_true",
        help="Confirm that a current PostgreSQL backup has been completed and verified.",
    )
    args = parser.parse_args()

    if args.apply and not args.backup_confirmed:
        parser.error("--apply requires --backup-confirmed after a verified PostgreSQL backup.")
    if args.backup_confirmed and not args.apply:
        parser.error("--backup-confirmed is only valid together with --apply.")

    engine = create_engine(_database_url(), pool_pre_ping=True)
    try:
        if args.apply:
            with engine.begin() as connection:
                report = migrate(connection, apply=True)
        else:
            with engine.connect() as connection:
                report = migrate(connection, apply=False)
        print("Employee-code migration report:")
        for key, value in report.items():
            print(f"  {key}: {value}")
        if not args.apply:
            print("Read-only mode. No database schema or employee records were changed.")
            print("After verifying a current backup, apply with --apply --backup-confirmed.")
        elif report["applied"]:
            print("Migration applied and database indexes/constraints verified.")
        else:
            print("Migration was already applied; verification succeeded.")
        return 0
    except DuplicateEmployeeCodesError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"Migration failed safely: {exc}", file=sys.stderr)
        return 1
    finally:
        engine.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
