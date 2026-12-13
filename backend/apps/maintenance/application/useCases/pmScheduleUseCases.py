"""PM calendar schedule (برنامه‌ی زمان‌بندی PM تقویمی) — Phase 27.

A single cross-device read model for the maintenance calendar: the UI draws
one Jalali month grid and asks the API for every upcoming PM in that window.
Two event sources are merged — never double-counted:

1. **PM plans** (the recurring rules on each device): active plans whose
   derived ``nextDueOn`` falls inside the requested window, *plus* every
   overdue plan regardless of date, *plus* never-executed plans so they show
   up in the sidebar as undated.
2. **Device-level legacy PM** (``pmIntervalDays``): only for devices that
   carry no active plan at all, so a device covered by a named plan does not
   appear twice.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, timedelta

from apps.maintenance.application.dto.registryDtos import PmScheduleItemDto
from apps.maintenance.application.services.tenantResolver import (
    parseDateOrNone,
    resolveTenantId,
)
from apps.maintenance.application.useCases.registryUseCases import (
    PERMISSION_REGISTRY_VIEW,
    RegistryUseCaseBase,
)
from apps.maintenance.domain.entities.device import Device
from apps.maintenance.domain.repositories.maintenanceRepositories import DeviceFilters
from apps.maintenance.domain.services.pmScheduleRules import (
    SCHEDULE_MONTHLY_DATE,
    projectOccurrences,
)

# Window shape: the calendar page always passes fromDate/toDate explicitly;
# these defaults only guard direct API callers.
DEFAULT_WINDOW_DAYS = 60
DEVICE_PAGE_SIZE = 500


@dataclass(frozen=True)
class GetPmScheduleQuery:
    fromDate: str = ""
    toDate: str = ""
    discipline: str = ""
    #: Opt-in extras for the calendar grid: future repeats of each plan's rule
    #: and the executions recorded in the window (who did it).
    includeProjected: bool = False
    includeExecutions: bool = False


class GetPmScheduleUseCase(RegistryUseCaseBase):
    """Aggregated upcoming-PM feed for the maintenance calendar."""

    requiredAction = PERMISSION_REGISTRY_VIEW

    def perform(self, query: GetPmScheduleQuery) -> list[PmScheduleItemDto]:
        tenantId = resolveTenantId("")
        asOf = self.clock.nowUtc().date()
        startDay = parseDateOrNone(query.fromDate) or asOf
        endDay = parseDateOrNone(query.toDate) or asOf + timedelta(days=DEFAULT_WINDOW_DAYS)
        discipline = query.discipline.strip()

        plans = [
            plan
            for plan in self.registryRepository.listPlans(tenantId, discipline=discipline)
            if plan.active
        ]

        # Join device code/name onto each plan row (Device is the display
        # context of a PM), paged so large plants are not clipped.
        deviceById: dict[uuid.UUID, Device] = {}
        page = 1
        while True:
            devicePage = self.deviceRepository.list(
                DeviceFilters(tenantId=tenantId, page=page, pageSize=DEVICE_PAGE_SIZE)
            )
            for device in devicePage.items:
                deviceById[device.id] = device
            if not devicePage.items or len(deviceById) >= devicePage.totalCount:
                break
            page += 1

        items: list[PmScheduleItemDto] = []
        plannedDeviceIds: set[uuid.UUID] = set()
        for plan in plans:
            plannedDeviceIds.add(plan.deviceId)
            device = deviceById.get(plan.deviceId)
            due = plan.nextDueOn()
            overdue = plan.isOverdue(asOf)
            common = {
                "source": "plan",
                "planId": str(plan.id),
                "deviceId": str(plan.deviceId),
                "deviceCode": device.code if device is not None else "",
                "deviceName": device.name if device is not None else "",
                "title": plan.title,
                "discipline": plan.discipline,
                "responsibleName": plan.responsibleName,
                "estimatedMinutes": plan.estimatedMinutes,
                "periodDays": plan.periodDays() or 0,
                "scheduleMode": plan.scheduleMode if plan.isFixedDate else "interval",
                "dayOfMonth": plan.anchorDay or 0,
            }
            if due is None:
                # Never executed and no start date (or meter-driven): undated.
                items.append(PmScheduleItemDto(id=str(plan.id), status="undated", **common))
                continue
            # The current cycle — overdue ones are listed whatever the window.
            if overdue or startDay <= due <= endDay:
                items.append(
                    PmScheduleItemDto(
                        id=str(plan.id),
                        dueOn=due.isoformat(),
                        overdue=overdue,
                        status=_status(due, asOf, overdue),
                        **common,
                    )
                )
            # Later repeats of the rule, so a future month is not empty just
            # because its PM has not become "next" yet.
            period = plan.periodDays() or 0
            if not query.includeProjected or period <= 0:
                continue
            following = projectOccurrences(
                firstDue=due,
                scheduleMode=SCHEDULE_MONTHLY_DATE if plan.isFixedDate else "interval",
                periodDays=period,
                frequencyEvery=plan.frequencyEvery,
                anchorDay=plan.anchorDay,
                windowStart=startDay,
                windowEnd=endDay,
            )
            for occurrence in following:
                if occurrence == due:
                    continue
                items.append(
                    PmScheduleItemDto(
                        id=f"{plan.id}:{occurrence.isoformat()}",
                        dueOn=occurrence.isoformat(),
                        projected=True,
                        status=_status(occurrence, asOf, False),
                        **common,
                    )
                )

        # Executions recorded in the window — the "who did it" side of the
        # calendar (performer, done / not-done counts from the e-form).
        planById = {plan.id: plan for plan in plans}
        executions = (
            self.registryRepository.listExecutions(tenantId, fromDate=startDay, toDate=endDay)
            if query.includeExecutions
            else []
        )
        for run in executions:
            if discipline and run.discipline != discipline:
                continue
            plan = planById.get(run.planId)
            device = deviceById.get(run.deviceId)
            items.append(
                PmScheduleItemDto(
                    id=f"execution-{run.id}",
                    source="execution",
                    planId=str(run.planId),
                    deviceId=str(run.deviceId),
                    deviceCode=device.code if device is not None else "",
                    deviceName=device.name if device is not None else "",
                    title=plan.title if plan is not None else "PM",
                    discipline=run.discipline,
                    responsibleName=plan.responsibleName if plan is not None else "",
                    estimatedMinutes=run.durationMinutes,
                    dueOn=run.performedOn.isoformat(),
                    status="done",
                    executionId=str(run.id),
                    performedByName=run.performedByName,
                    onTime=run.onTime,
                    doneCount=run.doneCount,
                    notDoneCount=run.notDoneCount,
                )
            )

        # Legacy device-level PM — only for devices with no active plan.
        for device in deviceById.values():
            deviceId = device.id
            if deviceId in plannedDeviceIds:
                continue
            department = str(device.department)
            if discipline and department != discipline:
                continue
            due = device.nextDueDate()
            if due is None:
                continue
            overdue = asOf > due
            if not overdue and not (startDay <= due <= endDay):
                continue
            interval = device.pmIntervalDays
            items.append(
                PmScheduleItemDto(
                    id=f"device-{deviceId}",
                    source="device",
                    deviceId=str(deviceId),
                    deviceCode=device.code,
                    deviceName=device.name,
                    title=f"PM بازه‌ای هر {interval} روز",
                    discipline=department,
                    periodDays=interval,
                    dueOn=due.isoformat() if isinstance(due, date) else "",
                    overdue=overdue,
                    status=_status(due, asOf, overdue),
                )
            )

        items.sort(key=lambda item: (0 if item.overdue else 1, item.dueOn or "9999-99-99"))
        return items


def _status(due: date, asOf: date, overdue: bool) -> str:
    if overdue:
        return "overdue"
    if due == asOf:
        return "today"
    return "planned"
