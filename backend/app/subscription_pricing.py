"""Central AtendEase subscription pricing rules.

Keep the internal custom-plan rate in this backend module only. Public quotes
return the final capacity and total monthly amount, never the per-employee rate.
"""
from math import ceil

CUSTOM_RATE_PER_EMPLOYEE = 18
CUSTOM_CAPACITY_STEP = 25

PUBLIC_PLANS = (
    {"code": "free", "name": "Free", "employee_limit": 1, "monthly_price": 0},
    {"code": "basic", "name": "Basic", "employee_limit": 15, "monthly_price": 299},
    {"code": "standard", "name": "Standard", "employee_limit": 25, "monthly_price": 499},
    {"code": "professional", "name": "Professional", "employee_limit": 50, "monthly_price": 999},
)


def get_pricing_quote(employee_count: int) -> dict:
    """Return the lowest matching public plan or a rounded custom quotation."""
    if isinstance(employee_count, bool) or not isinstance(employee_count, int) or employee_count < 1:
        raise ValueError("Employee count must be a positive whole number.")

    for plan in PUBLIC_PLANS:
        if employee_count <= plan["employee_limit"]:
            return {
                "plan_code": plan["code"],
                "plan_name": plan["name"],
                "employee_limit": plan["employee_limit"],
                "monthly_price": plan["monthly_price"],
                "is_custom": False,
            }

    capacity = ceil(employee_count / CUSTOM_CAPACITY_STEP) * CUSTOM_CAPACITY_STEP
    return {
        "plan_code": "custom",
        "plan_name": "Custom",
        "employee_limit": capacity,
        "monthly_price": capacity * CUSTOM_RATE_PER_EMPLOYEE,
        "is_custom": True,
    }


def ensure_pricing_plans(db, plan_model) -> None:
    """Idempotently seed/update the public plan catalogue without deleting legacy plans."""
    for definition in PUBLIC_PLANS:
        plan = db.query(plan_model).filter(plan_model.name == definition["name"]).first()
        values = {
            "monthly_price": definition["monthly_price"],
            "annual_price": definition["monthly_price"] * 12,
            "max_employees": definition["employee_limit"],
            # All plans have the same feature set; only employee capacity differs.
            "max_admins": 5,
            "storage_limit_mb": 1000,
            "features_json": '["All AtendEase features"]',
            "is_active": True,
        }
        if plan is None:
            db.add(plan_model(name=definition["name"], **values))
        else:
            for field, value in values.items():
                setattr(plan, field, value)
    db.flush()


def remaining_employee_slots(employee_limit: int, active_employee_count: int) -> int:
    """Calculate available subscription slots from active employee usage."""
    if employee_limit < 0 or active_employee_count < 0:
        raise ValueError("Employee limit and active employee count cannot be negative.")
    return max(0, employee_limit - active_employee_count)


def validate_employee_capacity(employee_limit: int, active_employee_count: int, requested: int = 1) -> int:
    """Return remaining slots or reject a change that exceeds the plan capacity."""
    if requested < 0:
        raise ValueError("Requested employee count cannot be negative.")
    available = remaining_employee_slots(employee_limit, active_employee_count)
    if requested > available:
        raise ValueError(
            f"Subscription limit reached: {active_employee_count} active employees, "
            f"{employee_limit} allowed, {available} slots available."
        )
    return available
