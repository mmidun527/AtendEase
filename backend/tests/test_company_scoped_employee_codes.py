from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import os
from threading import Barrier

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from types import SimpleNamespace

from app import main as api_main, models
from app.database import Base
from migrations.employee_code_company_unique import (
    DuplicateEmployeeCodesError,
    assert_no_duplicate_codes,
)


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return engine, factory


def make_company(db, name):
    company = models.Company(name=name, max_employees=100)
    db.add(company)
    db.flush()
    return company


def admin_for(company, username):
    return SimpleNamespace(company_id=company.id, username=username)


def create_employee(db, company, username, code, name):
    db.info["company_id"] = company.id
    return api_main.create_employee(
        api_main.EmployeeCreate(
            employee_code=code,
            full_name=name,
            department_id=None,
        ),
        db,
        admin_for(company, username),
    )


def test_same_employee_codes_are_allowed_in_different_companies_and_rejected_within_one():
    engine, factory = make_db()
    db = factory()
    company_a = make_company(db, "Company A")
    company_b = make_company(db, "Company B")
    db.commit()

    created_a = [
        create_employee(db, company_a, "admin-a", code, f"Employee A{index}")
        for index, code in enumerate(("001", "002", "003"), start=1)
    ]
    created_b = [
        create_employee(db, company_b, "admin-b", code, f"Employee B{index}")
        for index, code in enumerate(("001", "002", "003"), start=1)
    ]

    assert [row.employee_code for row in created_a] == ["001", "002", "003"]
    assert [row.employee_code for row in created_b] == ["001", "002", "003"]
    assert len({row.id for row in created_a + created_b}) == 6

    db.info["company_id"] = company_a.id
    with pytest.raises(HTTPException) as duplicate:
        create_employee(db, company_a, "admin-a", "001", "Duplicate A1")
    assert duplicate.value.status_code == 409
    assert "this company" in duplicate.value.detail.lower()

    db.info["company_id"] = company_a.id
    visible_a = api_main.list_employees(include_inactive=True, db=db, admin=admin_for(company_a, "admin-a"))
    assert {row.employee_code for row in visible_a} == {"001", "002", "003"}
    assert {row.full_name for row in visible_a} == {"Employee A1", "Employee A2", "Employee A3"}

    db.info["company_id"] = company_b.id
    visible_b = api_main.list_employees(include_inactive=True, db=db, admin=admin_for(company_b, "admin-b"))
    assert {row.employee_code for row in visible_b} == {"001", "002", "003"}
    assert {row.full_name for row in visible_b} == {"Employee B1", "Employee B2", "Employee B3"}

    db.info["company_id"] = company_a.id
    stats_a = api_main.employee_statistics(db, admin_for(company_a, "admin-a"))
    assert stats_a["total_employees"] == 3
    db.info["company_id"] = company_b.id
    stats_b = api_main.employee_statistics(db, admin_for(company_b, "admin-b"))
    assert stats_b["total_employees"] == 3

    db.close()
    engine.dispose()


def test_employee_import_preview_checks_codes_only_in_the_authenticated_company():
    engine, factory = make_db()
    db = factory()
    company_a = make_company(db, "Import Company A")
    company_b = make_company(db, "Import Company B")
    db.info["company_id"] = company_a.id
    db.add(models.Employee(
        company_id=company_a.id, employee_code="001", full_name="Existing A",
    ))
    db.commit()

    csv_content = b"Employee ID,Employee Name,Department\n001,New Employee,\n"

    preview_a = api_main._preview_employee_import(
        csv_content, "employees.csv", db, company_a.id
    )
    assert preview_a["invalid_rows"] == 1
    assert not preview_a["rows"][0]["valid"]
    assert "already exists" in preview_a["rows"][0]["errors"][0].lower()

    preview_b = api_main._preview_employee_import(
        csv_content, "employees.csv", db, company_b.id
    )
    assert preview_b["valid_rows"] == 1
    assert preview_b["invalid_rows"] == 0
    db.close()
    engine.dispose()


def test_employee_model_has_company_composite_uniqueness_and_preserves_relationships():
    engine, factory = make_db()
    db = factory()
    company_a = make_company(db, "Integrity Company A")
    company_b = make_company(db, "Integrity Company B")
    db.info["company_id"] = company_a.id
    department_a = models.Department(name="Production")
    db.add(department_a)
    db.flush()
    employee_a = models.Employee(
        company_id=company_a.id,
        employee_code="001",
        full_name="A Employee",
        department_id=department_a.id,
    )
    db.add(employee_a)
    db.flush()
    punch = models.PunchEvent(
        employee_id=employee_a.id,
        event_type="IN",
        occurred_at=datetime(2026, 11, 24, 9, 0),
        source="manual",
        confidence=0.9,
    )
    db.add(punch)
    db.commit()

    db.info["company_id"] = company_b.id
    employee_b = models.Employee(
        company_id=company_b.id,
        employee_code="001",
        full_name="B Employee",
    )
    db.add(employee_b)
    db.commit()

    db.info["company_id"] = company_a.id
    duplicate = models.Employee(
        company_id=company_a.id,
        employee_code="001",
        full_name="Duplicate A",
    )
    db.add(duplicate)
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()

    saved_a = db.query(models.Employee).filter(
        models.Employee.company_id == company_a.id,
        models.Employee.employee_code == "001",
    ).one()
    saved_punch = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == saved_a.id
    ).one()
    saved_department = db.query(models.Department).filter(
        models.Department.id == saved_a.department_id,
        models.Department.company_id == company_a.id,
    ).one()
    assert saved_punch.id == punch.id
    assert saved_department.name == "Production"
    db.info["company_id"] = company_b.id
    assert db.query(models.Employee).filter(
        models.Employee.company_id == company_b.id
    ).count() == 1
    db.close()
    engine.dispose()


def test_migration_preflight_detects_same_company_duplicates_without_modifying_data():
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(text(
            "CREATE TABLE employees (id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL, employee_code VARCHAR(40) NOT NULL)"
        ))
        connection.execute(text(
            "INSERT INTO employees (id, company_id, employee_code) VALUES "
            "(1, 1, '001'), (2, 1, '001'), (3, 2, '001')"
        ))

    with engine.connect() as connection:
        with pytest.raises(DuplicateEmployeeCodesError) as error:
            assert_no_duplicate_codes(connection)
        assert error.value.duplicates == [{
            "company_id": 1, "employee_code": "001", "duplicate_count": 2
        }]
        assert connection.execute(text("SELECT COUNT(*) FROM employees")).scalar_one() == 3
    engine.dispose()


@pytest.mark.skipif(
    not os.getenv("ATTENDEASE_TEST_POSTGRES_URL"),
    reason="Set ATTENDEASE_TEST_POSTGRES_URL to run real PostgreSQL concurrency coverage.",
)
def test_postgres_concurrent_duplicate_employee_code_has_one_winner():
    """Exercise the composite unique index with concurrent independent transactions."""
    url = os.getenv("ATTENDEASE_TEST_POSTGRES_URL")
    concurrent_engine = create_engine(url, pool_size=5, max_overflow=0)
    Base.metadata.create_all(concurrent_engine)
    test_factory = sessionmaker(
        bind=concurrent_engine, autoflush=False, expire_on_commit=False
    )
    with test_factory() as setup:
        company = models.Company(name="Concurrent Employee Code Test", max_employees=100)
        setup.add(company)
        setup.commit()
        company_id = company.id

    barrier = Barrier(2)

    def insert_duplicate(name):
        with test_factory() as session:
            employee = models.Employee(
                company_id=company_id,
                employee_code="RACE-001",
                full_name=name,
            )
            barrier.wait(timeout=10)
            session.add(employee)
            try:
                session.commit()
                return "created"
            except IntegrityError:
                session.rollback()
                return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(insert_duplicate, ("Concurrent A", "Concurrent B")))

    assert sorted(outcomes) == ["conflict", "created"]
    with test_factory() as verify:
        assert verify.query(models.Employee).filter(
            models.Employee.company_id == company_id,
            models.Employee.employee_code == "RACE-001",
        ).count() == 1
        verify.query(models.Employee).filter(
            models.Employee.company_id == company_id
        ).delete(synchronize_session=False)
        verify.query(models.Company).filter(models.Company.id == company_id).delete()
        verify.commit()
    concurrent_engine.dispose()
