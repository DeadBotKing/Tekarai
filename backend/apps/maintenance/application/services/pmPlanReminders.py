"""In-site reminders for PM plans (یادآور داخل سایت برای برنامه‌های PM).

The legacy ``sendPmReminders`` scan only knows the device-level PM interval.
This scan covers the named PM plans on each device's profile:

* ``pmPlanDueSoon``  — the plan falls due within ``leadDays`` days, and again
  on the day itself («امروز»);
* ``pmPlanOverdue``  — the due day passed without an execution.

Recipients are resolved here, at the source: the plan's responsible person
(پرسنل نت → linked user account) plus the holders of the maintenance-manager
role. When nobody qualifies the tenant administrators get it, so a reminder is
never created for nobody.

Delivery is **in-app only** (the bell / notification centre) — the route pins
the channel, so no SMS or e-mail is ever produced by these events.

Idempotent: every event carries a deterministic id (plan + due date + kind),
so the scan can run every hour, and also opportunistically when the PM screens
are opened, without duplicating notifications. Recording an execution moves the
due date, which yields fresh ids for the next cycle.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime

from django.core.cache import cache
from django.utils import timezone

from apps.maintenance.domain.services.jalaliCalendar import dateToJalali
from apps.sharedKernel.domain.events import DomainEvent
from apps.sharedKernel.infrastructure.wiring import defaultEventDispatcher

logger = logging.getLogger(__name__)

EVENT_DUE_SOON = "pmPlanDueSoon"
EVENT_OVERDUE = "pmPlanOverdue"
MANAGER_ROLES = ["maintenanceManager"]
FALLBACK_ROLES = ["tenantAdmin", "platformAdmin"]
DEFAULT_LEAD_DAYS = 3
#: Opportunistic scans (triggered by page loads) run at most this often.
AUTO_SCAN_SECONDS = 60 * 60


@dataclass(frozen=True)
class PmPlanReminderItem:
    planId: str
    deviceId: str
    deviceCode: str
    title: str
    dueOn: str
    daysLeft: int
    kind: str  # dueSoon | today | overdue
    responsibleName: str = ""
    recipients: int = 0


@dataclass(frozen=True)
class PmPlanReminderRun:
    asOf: str
    leadDays: int
    scanned: int = 0
    dueSoon: int = 0
    today: int = 0
    overdue: int = 0
    items: list[PmPlanReminderItem] = field(default_factory=list)


def jalaliText(value: date) -> str:
    jy, jm, jd = dateToJalali(value)
    return f"{jy:04d}/{jm:02d}/{jd:02d}"


def _recipients(tenantId: uuid.UUID, responsibleUserId: uuid.UUID | None) -> list[str]:
    from apps.identity.application.services import profileDirectory

    recipients: list[str] = []
    if responsibleUserId:
        recipients.append(str(responsibleUserId))
    recipients.extend(str(x) for x in profileDirectory.userIdsOfRole(tenantId, MANAGER_ROLES))
    if not recipients:
        recipients.extend(
            str(x) for x in profileDirectory.userIdsOfRole(tenantId, FALLBACK_ROLES)
        )
    return list(dict.fromkeys(recipients))


def scanPmPlanReminders(
    tenantId: uuid.UUID,
    *,
    leadDays: int = DEFAULT_LEAD_DAYS,
    now: datetime | None = None,
    dispatch: bool = True,
) -> PmPlanReminderRun:
    """Find due-soon / due-today / overdue PM plans of one tenant and notify."""
    from apps.maintenance.infrastructure.models import (
        DeviceModel,
        MaintenancePersonnelModel,
        PmPlanModel,
    )
    from apps.maintenance.infrastructure.repositories.assetRegistryRepositoryImpl import (
        DeviceRegistryRepositoryDjango,
    )

    now = now or timezone.now()
    asOf = timezone.localtime(now).date() if timezone.is_aware(now) else now.date()
    leadDays = max(0, int(leadDays))
    dispatcher = defaultEventDispatcher() if dispatch else None

    models = list(PmPlanModel.objects.filter(tenantId=tenantId, deletedAt__isnull=True, active=True))
    deviceIds = {model.deviceId for model in models}
    devices = {
        row["id"]: row
        for row in DeviceModel.objects.filter(
            tenantId=tenantId, id__in=deviceIds, deletedAt__isnull=True
        ).values("id", "code", "name", "status")
    }
    personnelIds = {model.responsiblePersonnelId for model in models if model.responsiblePersonnelId}
    linkedUsers = {
        row["id"]: row["linkedUserId"]
        for row in MaintenancePersonnelModel.objects.filter(
            tenantId=tenantId, id__in=personnelIds
        ).values("id", "linkedUserId")
    }

    counts = {"dueSoon": 0, "today": 0, "overdue": 0}
    items: list[PmPlanReminderItem] = []
    for model in models:
        device = devices.get(model.deviceId)
        if device is None or str(device.get("status", "")).lower() in ("retired", "disposed"):
            continue
        plan = DeviceRegistryRepositoryDjango.toPlan(model)
        if plan.isMeterDriven:
            continue
        due = plan.nextDueOn()
        if due is None:
            continue
        daysLeft = (due - asOf).days
        if plan.isOverdue(asOf):
            kind, eventName = "overdue", EVENT_OVERDUE
        elif daysLeft == 0:
            kind, eventName = "today", EVENT_DUE_SOON
        elif 0 < daysLeft <= leadDays:
            kind, eventName = "dueSoon", EVENT_DUE_SOON
        else:
            continue
        counts[kind] += 1
        recipients: list[str] = []
        if dispatcher is not None:
            recipients = _recipients(
                tenantId, linkedUsers.get(model.responsiblePersonnelId)
            )
        items.append(
            PmPlanReminderItem(
                planId=str(plan.id),
                deviceId=str(plan.deviceId),
                deviceCode=device["code"],
                title=plan.title,
                dueOn=due.isoformat(),
                daysLeft=daysLeft,
                kind=kind,
                responsibleName=plan.responsibleName,
                recipients=len(recipients),
            )
        )
        if dispatcher is None or not recipients:
            continue
        dueText = jalaliText(due)
        who = f" — مجری: {plan.responsibleName}" if plan.responsibleName else ""
        if kind == "overdue":
            title = f"PM عقب‌افتاده: \u2066{device['code']}\u2069"
            body = (
                f"«{plan.title}» دستگاه \u2066{device['code']}\u2069 ({device['name']}) "
                f"از موعد {dueText} گذشته و هنوز ثبت نشده است{who}."
            )
        elif kind == "today":
            title = f"PM امروز: \u2066{device['code']}\u2069"
            body = f"«{plan.title}» دستگاه \u2066{device['code']}\u2069 ({device['name']}) امروز {dueText} موعد دارد{who}."
        else:
            title = f"PM نزدیک: \u2066{device['code']}\u2069"
            body = (
                f"«{plan.title}» دستگاه \u2066{device['code']}\u2069 ({device['name']}) "
                f"{daysLeft} روز دیگر ({dueText}) موعد دارد{who}."
            )
        try:
            dispatcher.dispatch(
                DomainEvent(
                    name=eventName,
                    occurredAt=now,
                    tenantId=tenantId,
                    payload={
                        "eventId": f"{eventName}:{plan.id}:{due.isoformat()}:{kind}",
                        "sourceId": str(plan.id),
                        "recipientIds": recipients,
                        "planId": str(plan.id),
                        "deviceId": str(plan.deviceId),
                        "deviceCode": device["code"],
                        "deviceName": device["name"],
                        "planTitle": plan.title,
                        "dueDate": due.isoformat(),
                        "dueDateJalali": dueText,
                        "daysLeft": daysLeft,
                        "kind": kind,
                        "responsibleName": plan.responsibleName,
                        "title": title,
                        "body": body,
                        "actionUrl": f"/app/maintenance/devices/{plan.deviceId}/profile?tab=pm",
                    },
                )
            )
        except Exception:  # noqa: BLE001 — one bad plan must not stop the scan
            logger.exception("PM plan reminder failed", extra={"planId": str(plan.id)})

    return PmPlanReminderRun(
        asOf=asOf.isoformat(),
        leadDays=leadDays,
        scanned=len(models),
        dueSoon=counts["dueSoon"],
        today=counts["today"],
        overdue=counts["overdue"],
        items=items,
    )


def maybeScanPmPlanReminders(tenantId: uuid.UUID) -> bool:
    """Run the scan at most once an hour per tenant, from ordinary page loads.

    The scheduled task is the primary trigger; this keeps reminders flowing on
    a server where the task was never registered or the machine slept through
    it. Never raises — a reminder problem must not break the page.
    """
    key = f"tekarai:pmPlanReminders:lastScan:{tenantId}"
    try:
        if not cache.add(key, "1", AUTO_SCAN_SECONDS):
            return False
        scanPmPlanReminders(tenantId)
        return True
    except Exception:  # noqa: BLE001
        logger.exception("Opportunistic PM reminder scan failed")
        return False
