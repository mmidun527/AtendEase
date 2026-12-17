from pydantic import BaseModel, ConfigDict, Field
from datetime import datetime, date

class HealthResponse(BaseModel):
    status: str
    database: str
    app_version: str

class DepartmentCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)

class DepartmentRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    name: str
    is_active: bool

class DepartmentUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class DepartmentDeactivate(BaseModel):
    action: str = Field(pattern=r"^(move|unassign)$")
    destination_department_id: int | None = None
    reason: str = Field(min_length=3, max_length=1000)


class EmployeeDepartmentAssignmentRequest(BaseModel):
    employee_ids: list[int] = Field(min_length=1, max_length=500)
    destination_department_id: int | None = None
    reason: str = Field(min_length=3, max_length=1000)

class EmployeeCreate(BaseModel):
    employee_code: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")
    full_name: str = Field(min_length=1, max_length=160)
    department_id: int | None = None

class EmployeeUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=160)
    department_id: int | None = None
    is_active: bool | None = None
    department_change_reason: str | None = Field(default=None, min_length=3, max_length=1000)

class EmployeeRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    employee_code: str
    full_name: str
    department_id: int | None
    department_name: str | None = None
    is_active: bool
    created_at: datetime
    enrollment_image_count: int = 0
    face_enrollment_status: str = "not_enrolled"
    recognition_ready: bool = False


class PunchCreate(BaseModel):
    employee_id: int
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    confidence: float = Field(ge=0.0, le=1.0)
    punch_token: str = Field(min_length=20, max_length=200)
    source: str = Field(default="mobile_camera", max_length=30)

class PunchRead(BaseModel):
    id: int
    employee_id: int
    employee_code: str
    full_name: str
    event_type: str
    occurred_at: datetime
    confidence: float | None
    source: str
    next_punch: str

class AttendanceDayResponse(BaseModel):
    work_date: date
    employees: list[dict]
    totals: dict


class AutoPunchPayload(BaseModel):
    employee_id: int
    confidence: float = Field(ge=0.0, le=1.0)
    punch_token: str = Field(min_length=20, max_length=200)


class PendingPunchResolutionPayload(BaseModel):
    action: str = Field(pattern=r"^(close_previous_and_start_new|use_pending_as_previous_out)$")
    previous_out_at: datetime | None = None
    reason: str = Field(min_length=5, max_length=1000)


class PendingPunchResolutionPayload(BaseModel):
    action: str = Field(pattern=r"^(close_previous_and_start_new|use_pending_as_previous_out)$")
    previous_out_at: datetime | None = None
    reason: str = Field(min_length=5, max_length=1000)

class OfflinePunchEventPayload(BaseModel):
    event_id: str = Field(min_length=36, max_length=36, pattern=r"^[0-9a-fA-F-]{36}$")
    employee_id: int = Field(gt=0)
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    captured_at: datetime
    confidence: float = Field(ge=0.0, le=1.0)


class OfflinePunchSyncPayload(BaseModel):
    events: list[OfflinePunchEventPayload] = Field(min_length=1, max_length=100)

