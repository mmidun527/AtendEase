from datetime import datetime, date, time
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from app.database import Base
from app import models
from app.attendance_service import attendance_work_date, employee_day_summary


def test_company_scope_and_department_names_are_isolated():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    Session = sessionmaker(engine, autoflush=False)
    db = Session()
    a, b = models.Company(name='Company A'), models.Company(name='Company B')
    db.add_all([a, b]); db.flush()
    db.info['company_id'] = a.id
    db.add(models.Department(name='Production')); db.commit()
    db.info['company_id'] = b.id
    db.add(models.Department(name='Production')); db.commit()
    db.info['company_id'] = a.id
    assert len(db.query(models.Department).all()) == 1
    db.info['company_id'] = b.id
    assert len(db.query(models.Department).all()) == 1
    db.close()


def test_attendance_day_start_rolls_early_punch_to_previous_day():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    Session = sessionmaker(engine, autoflush=False)
    db = Session()
    company = models.Company(name='Shift Co'); db.add(company); db.flush()
    db.info['company_id'] = company.id
    db.add(models.AttendanceSettings(attendance_day_start=time(4, 0)))
    employee = models.Employee(employee_code='E1', full_name='Test Employee')
    db.add(employee); db.commit()
    assert attendance_work_date(db, datetime(2026, 11, 6, 3, 59)) == date(2026, 11, 5)
    assert attendance_work_date(db, datetime(2026, 11, 6, 4, 0)) == date(2026, 11, 6)
    db.add_all([
        models.PunchEvent(employee_id=employee.id, event_type='IN', occurred_at=datetime(2026,11,6,3,0), source='testing'),
        models.PunchEvent(employee_id=employee.id, event_type='OUT', occurred_at=datetime(2026,11,6,3,30), source='testing'),
    ]); db.commit()
    row = employee_day_summary(db, employee, date(2026,11,5))
    assert row['total_minutes'] == 30
    assert row['has_punch'] is True
    db.close()
