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


def test_developer_testing_is_sandbox_only_and_customer_company_data_is_protected():
    db = make_db()
    customer = models.Company(name="Real Customer Company")
    db.add(customer)
    db.flush()
    customer_employee = models.Employee(
        employee_code="CUST-001", full_name="Customer Employee",
        company_id=customer.id, created_at=datetime(2020, 1, 1),
    )
    db.add(customer_employee)
    db.flush()
    customer_event = models.PunchEvent(
        employee_id=customer_employee.id, company_id=customer.id,
        event_type="IN", occurred_at=datetime(2026, 6, 1, 9, 0), source="manual",
    )
    db.add(customer_event)
    db.commit()
    developer = {"sub": "developer-test"}

    sandbox = api_main.developer_get_sandbox(developer, db)
    assert sandbox["is_isolated"] is True
    assert sandbox["employee_count"] == 6
    sandbox_id = sandbox["company_id"]
    sandbox_employee_id = sandbox["employees"][0]["id"]

    # Developer testing endpoints must reject real customer company IDs.
    try:
        api_main.developer_testing_employees(customer.id, developer, db)
    except api_main.HTTPException as exc:
        assert exc.status_code == 403
    else:
        raise AssertionError("Customer company must not be used for developer testing")

    payload = api_main.TestingPunchPayload(
        employee_id=sandbox_employee_id,
        event_type="IN",
        occurred_at=datetime(2026, 6, 1, 9, 0),
    )
    created = api_main.developer_create_testing_punch(sandbox_id, payload, developer, db)
    assert created["source"] == "testing"
    listed = api_main.developer_testing_punches(sandbox_id, 2026, 6, developer, db)
    assert len(listed) == 1
    assert listed[0]["employee_code"] == sandbox["employees"][0]["employee_code"]

    removed = api_main.developer_delete_testing_punch(sandbox_id, created["id"], developer, db)
    assert removed["message"] == "Testing punch deleted"
    assert api_main.developer_testing_punches(sandbox_id, 2026, 6, developer, db) == []

    # Confirm the real customer's attendance record remains untouched.
    previous_scope = db.info.pop("company_id", None)
    customer_events = db.query(models.PunchEvent).filter(
        models.PunchEvent.id == customer_event.id,
        models.PunchEvent.company_id == customer.id,
    ).count()
    if previous_scope is not None:
        db.info["company_id"] = previous_scope
    assert customer_events == 1
    db.close()

# Phase 26 Developer Control Center regression checks
def test_developer_company_create_rejects_whitespace_name():
    db = make_db()
    payload = api_main.DeveloperCompanyCreatePayload(
        company_name="   ", admin_username="new-admin", admin_password="long-enough-password"
    )
    try:
        api_main.developer_create_company(payload, {"sub": "developer-test"}, db)
    except api_main.HTTPException as exc:
        assert exc.status_code == 422
    else:
        raise AssertionError("Whitespace-only company name should be rejected")
    assert db.query(models.Company).count() == 0


def test_developer_company_update_rejects_whitespace_name():
    db = make_db()
    company = models.Company(name="Phase 26 Test Company")
    db.add(company)
    db.commit()
    payload = api_main.DeveloperCompanyUpdate(name="   ")
    try:
        api_main.developer_update_company(company.id, payload, {"sub": "developer-test"}, db)
    except api_main.HTTPException as exc:
        assert exc.status_code == 422
    else:
        raise AssertionError("Whitespace-only company name should be rejected")
    db.refresh(company)
    assert company.name == "Phase 26 Test Company"


def test_phase26_preserves_preexisting_developer_console_models():
    assert hasattr(models, "DeveloperFeatureSetting")
    assert hasattr(models, "CompanyFeatureOverride")
    assert hasattr(models, "DeveloperRegistrationSetting")
    assert hasattr(models, "CompanySuspensionHistory")


def test_developer_company_last_activity_sort_includes_punches():
    db = make_db()
    older = models.Company(name="Older Activity Company")
    newer = models.Company(name="Newer Activity Company")
    db.add_all([older, newer])
    db.flush()
    older_employee = models.Employee(employee_code="A26-01", full_name="Older", company_id=older.id, created_at=datetime(2020, 1, 1))
    newer_employee = models.Employee(employee_code="A26-02", full_name="Newer", company_id=newer.id, created_at=datetime(2020, 1, 1))
    db.add_all([older_employee, newer_employee])
    db.flush()
    db.add_all([
        models.PunchEvent(employee_id=older_employee.id, company_id=older.id, event_type="IN", occurred_at=datetime(2026, 1, 1, 9, 0), source="testing"),
        models.PunchEvent(employee_id=newer_employee.id, company_id=newer.id, event_type="IN", occurred_at=datetime(2026, 1, 2, 9, 0), source="testing"),
    ])
    db.commit()
    result = api_main.developer_company_list(
        search="", status="all", sort="last_activity_desc", created_after="", created_before="",
        min_employees=None, max_employees=None, page=1, page_size=25,
        developer={"sub": "developer-test"}, db=db,
    )
    assert [company["company_id"] for company in result["companies"]][:2] == [newer.id, older.id]


# Phase 27: tenant-scoped insert regression
def test_scoped_session_overrides_legacy_company_id_default_on_new_tenant_rows():
    db = make_db()
    company_a = models.Company(name="Tenant Scope A")
    company_b = models.Company(name="Tenant Scope B")
    db.add_all([company_a, company_b])
    db.flush()

    # Department.company_id has a legacy default of 1. A scoped session must
    # assign the active tenant instead of letting that default leak across tenants.
    db.info["company_id"] = company_b.id
    department = models.Department(name="Scoped Department")
    db.add(department)
    db.flush()
    assert department.company_id == company_b.id

    db.commit()
    db.info["company_id"] = company_a.id
    assert db.query(models.Department).filter(models.Department.id == department.id).first() is None
    db.info["company_id"] = company_b.id
    assert db.query(models.Department).filter(models.Department.id == department.id).first() is not None
    db.close()


# Phase 27: Admin testing endpoints must enforce tenant ownership explicitly.
def test_admin_testing_punch_endpoints_cannot_access_foreign_company_records():
    db = make_db()
    company_a = models.Company(name="Testing Scope A")
    company_b = models.Company(name="Testing Scope B")
    db.add_all([company_a, company_b])
    db.flush()
    employee_a = models.Employee(employee_code="P27-A", full_name="Company A", company_id=company_a.id, created_at=datetime(2020, 1, 1))
    employee_b = models.Employee(employee_code="P27-B", full_name="Company B", company_id=company_b.id, created_at=datetime(2020, 1, 1))
    db.add_all([employee_a, employee_b])
    db.flush()
    foreign_event = models.PunchEvent(employee_id=employee_b.id, company_id=company_b.id, event_type="IN", occurred_at=datetime(2026, 6, 1, 9, 0), source="testing")
    own_event = models.PunchEvent(employee_id=employee_a.id, company_id=company_a.id, event_type="IN", occurred_at=datetime(2026, 6, 1, 9, 0), source="testing")
    db.add_all([foreign_event, own_event])
    db.commit()
    db.info["company_id"] = company_a.id
    admin = models.AdminUser(username="scope-admin", company_id=company_a.id, role="admin", is_active=True)

    listed = api_main.list_testing_punches(2026, 6, db, admin)
    assert [row["employee_code"] for row in listed] == ["P27-A"]

    foreign_payload = api_main.TestingPunchPayload(employee_id=employee_b.id, event_type="IN", occurred_at=datetime(2026, 6, 2, 9, 0))
    try:
        api_main.create_testing_punch(foreign_payload, db, admin)
    except api_main.HTTPException as exc:
        assert exc.status_code == 404
    else:
        raise AssertionError("Company A must not create a testing punch for Company B employee")

    try:
        api_main.delete_testing_punch(foreign_event.id, db, admin)
    except api_main.HTTPException as exc:
        assert exc.status_code == 404
    else:
        raise AssertionError("Company A must not delete Company B testing punch")

    # Temporarily remove ORM tenant filtering to confirm the foreign record
    # still exists; the test above must not have deleted it.
    previous_scope = db.info.pop("company_id", None)
    assert db.query(models.PunchEvent).filter(models.PunchEvent.id == foreign_event.id).first() is not None
    if previous_scope is not None:
        db.info["company_id"] = previous_scope
    db.close()


def test_developer_test_company_restores_previous_scope_when_company_not_found():
    db = make_db()
    db.info["company_id"] = 123456
    try:
        api_main._developer_test_company(db, 987654, {"sub": "developer-test"})
    except api_main.HTTPException as exc:
        assert exc.status_code == 404
    else:
        raise AssertionError("Unknown company should fail")
    assert db.info.get("company_id") == 123456
    db.close()
