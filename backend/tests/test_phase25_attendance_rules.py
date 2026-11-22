from datetime import datetime
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models, main as api_main
from app.database import Base


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)()


def test_developer_testing_endpoints_are_company_scoped_and_only_mutate_testing_punches():
    db = make_db()
    company_a = models.Company(name="Developer Test A")
    company_b = models.Company(name="Developer Test B")
    db.add_all([company_a, company_b])
    db.flush()

    employee_a = models.Employee(
        employee_code="D25-A01", full_name="Company A Employee",
        company_id=company_a.id, created_at=datetime(2020, 1, 1),
    )
    employee_b = models.Employee(
        employee_code="D25-B01", full_name="Company B Employee",
        company_id=company_b.id, created_at=datetime(2020, 1, 1),
    )
    inactive_a = models.Employee(
        employee_code="D25-A02", full_name="Inactive Employee",
        company_id=company_a.id, is_active=False, created_at=datetime(2020, 1, 1),
    )
    db.add_all([employee_a, employee_b, inactive_a])
    db.flush()
    foreign_testing_event = models.PunchEvent(
        employee_id=employee_b.id, event_type="IN",
        occurred_at=datetime(2026, 6, 1, 9, 0), source="testing",
    )
    db.add(foreign_testing_event)
    db.commit()
    developer = {"sub": "developer-test"}

    employees = api_main.developer_testing_employees(company_a.id, developer, db)
    assert [row["employee_code"] for row in employees] == ["D25-A01"]

    payload = api_main.TestingPunchPayload(
        employee_id=employee_a.id,
        event_type="IN",
        occurred_at=datetime(2026, 6, 1, 9, 0),
    )
    created = api_main.developer_create_testing_punch(company_a.id, payload, developer, db)
    assert created["source"] == "testing"
    assert created["employee_code"] == "D25-A01"

    listed = api_main.developer_testing_punches(company_a.id, 2026, 6, developer, db)
    assert len(listed) == 1
    assert listed[0]["employee_code"] == "D25-A01"

    removed = api_main.developer_delete_testing_punch(company_a.id, created["id"], developer, db)
    assert removed["message"] == "Testing punch deleted"
    assert api_main.developer_testing_punches(company_a.id, 2026, 6, developer, db) == []
    assert db.query(models.PunchEvent).filter(models.PunchEvent.employee_id == employee_b.id).count() == 1
    db.close()
