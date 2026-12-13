"""§30 outbox integration — the notification consumer.

Integration events published by other contexts (Phase 08 outbox →
InProcessEventDispatcher) reach the notification engine here. The route
table below is CONFIGURATION (§8): adding a source event needs no code
change in the engine, only a new row in ``NOTIFICATION_EVENT_ROUTES``
(overridable via settings).
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from apps.sharedKernel.domain.events import DomainEvent
from apps.sharedKernel.infrastructure.wiring import defaultEventDispatcher

logger = logging.getLogger(__name__)

#: §30/§8 — event → notification shape. recipientSpec.type may reference
#: a payload field with ``$payload.<field>`` indirection.
DEFAULT_EVENT_ROUTES: dict[str, dict[str, Any]] = {
    "CommunicationMeetingCreatedV1": {
        "notificationType": "meeting.invitation",
        "category": "MEETING",
        "priority": "HIGH",
        "templateKey": "meeting.invitation",
        "recipientSpec": {"type": "MEETING", "value": "$payload.meetingId"},
        "titleData": {"meetingId": "$payload.meetingId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationMeetingStartedV1": {
        "notificationType": "meeting.started",
        "category": "MEETING",
        "priority": "NORMAL",
        "templateKey": "meeting.started",
        "recipientSpec": {"type": "MEETING", "value": "$payload.meetingId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationMeetingCancelledV1": {
        "notificationType": "meeting.cancelled",
        "category": "MEETING",
        "priority": "NORMAL",
        "templateKey": "meeting.cancelled",
        "recipientSpec": {"type": "MEETING", "value": "$payload.meetingId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationCallStartedV1": {
        "notificationType": "call.incoming",
        "category": "COMMUNICATION",
        "priority": "URGENT",
        "templateKey": "call.incoming",
        "recipientSpec": {"type": "CALL", "value": "$payload.callId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationMessageCreatedV1": {
        "notificationType": "message.received",
        "category": "COMMUNICATION",
        "priority": "LOW",
        "templateKey": "message.received",
        "digestible": True,
        "recipientSpec": {"type": "CONVERSATION", "value": "$payload.conversationId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationLetterCreatedV1": {
        "notificationType": "letter.created",
        "category": "DOCUMENT",
        "priority": "NORMAL",
        "templateKey": "letter.created",
        "recipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationRecordingStartedV1": {
        "notificationType": "recording.started",
        "category": "MEETING",
        "priority": "LOW",
        "templateKey": "recording.started",
        "recipientSpec": {"type": "MEETING", "value": "$payload.meetingId"},
        "sourceType": "COMMUNICATION",
    },
    "CommunicationAISummaryGeneratedV1": {
        "notificationType": "ai.summary",
        "category": "AI",
        "priority": "LOW",
        "templateKey": "ai.summary",
        "recipientSpec": {"type": "MEETING", "value": "$payload.meetingId"},
        "sourceType": "COMMUNICATION",
    },
    # -- Phase 5 (maintenance workflow) --------------------------------------
    # Maintenance work-order payloads carry ``assignedToName`` (a display name),
    # not a platform user id, so recipients are targeted by ROLE rather than by
    # individual. Adding/adjusting a maintenance notification is CONFIGURATION —
    # a new row here, no engine change (§8/§30).
    "workOrderAssigned": {
        "notificationType": "maintenance.workOrderAssigned",
        "category": "MAINTENANCE",
        "priority": "NORMAL",
        "templateKey": "maintenance.workOrderAssigned",
        "title": "درخواست کار جدید به شما ارجاع شد",
        "body": "یک درخواست کار به تیم فنی سپرده شد و در انتظار انجام است.",
        "recipientSpec": {"type": "ROLE", "value": ["maintenanceTechnician"]},
        "sourceType": "MAINTENANCE",
    },
    "workOrderSubmittedForApproval": {
        "notificationType": "maintenance.workOrderSubmittedForApproval",
        "category": "MAINTENANCE",
        "priority": "HIGH",
        "templateKey": "maintenance.workOrderSubmittedForApproval",
        "title": "درخواست کار در انتظار تأیید شماست",
        "body": "یک درخواست کار توسط تکنسین تکمیل و برای تأیید مدیر ارسال شد.",
        "recipientSpec": {"type": "ROLE", "value": ["maintenanceManager"]},
        # Operational alert: if the target role has no holders the
        # notification would be created for nobody, so fall back to admins.
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
    },
    "workOrderApproved": {
        "notificationType": "maintenance.workOrderApproved",
        "category": "MAINTENANCE",
        "priority": "NORMAL",
        "templateKey": "maintenance.workOrderApproved",
        "title": "درخواست کار شما تأیید و تکمیل شد",
        "body": "مدیر درخواست کار را تأیید کرد و وضعیت آن به «تکمیل‌شده» تغییر یافت.",
        "recipientSpec": {"type": "ROLE", "value": ["maintenanceTechnician"]},
        "sourceType": "MAINTENANCE",
    },
    "workOrderRejected": {
        "notificationType": "maintenance.workOrderRejected",
        "category": "MAINTENANCE",
        "priority": "HIGH",
        "templateKey": "maintenance.workOrderRejected",
        "title": "درخواست کار برای اصلاح بازگردانده شد",
        "body": "مدیر درخواست کار را رد کرد؛ لطفاً اصلاحات لازم را انجام دهید.",
        "recipientSpec": {"type": "ROLE", "value": ["maintenanceTechnician"]},
        "sourceType": "MAINTENANCE",
    },
    # -- PM schedule reminders (SendPmRemindersUseCase scan) ------------------
    # The scan emits one event per device per PM cycle with a deterministic
    # payload eventId (device + due date), so daily re-runs de-duplicate via
    # the §29 idempotency key. Recipients are the maintenance roles.
    "devicePmDueSoon": {
        "notificationType": "maintenance.pmDueSoon",
        "category": "MAINTENANCE",
        "priority": "HIGH",
        "templateKey": "maintenance.pmDueSoon",
        "title": "یادآوری نگهداری پیشگیرانه (PM)",
        "body": "سررسید نگهداری پیشگیرانه یک دستگاه نزدیک است؛ لطفاً برنامه‌ریزی کنید.",
        "recipientSpec": {
            "type": "ROLE",
            "value": ["maintenanceTechnician", "maintenanceManager"],
        },
        # Operational alert: if the target role has no holders the
        # notification would be created for nobody, so fall back to admins.
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
    },
    # -- Scheduled maintenance alerts (checkMaintenanceAlerts scan) -----------
    # Overdue open work orders (BR-WO-SLA) and low-stock rows carry weekly
    # deterministic eventIds, so daily cron re-runs stay duplicate-free.
    "workOrderOverdue": {
        "notificationType": "maintenance.workOrderOverdue",
        "category": "MAINTENANCE",
        "priority": "URGENT",
        "templateKey": "maintenance.workOrderOverdue",
        "title": "درخواست کار از SLA گذشته است",
        "body": "یک درخواست کار باز از موعد تعیین‌شده‌ی اولویت خود فراتر رفته و نیازمند تشدید است.",
        "recipientSpec": {
            "type": "ROLE",
            "value": ["maintenanceManager"],
        },
        # Operational alert: if the target role has no holders the
        # notification would be created for nobody, so fall back to admins.
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
    },
    "sparePartLowStock": {
        "notificationType": "maintenance.lowStock",
        "category": "MAINTENANCE",
        "priority": "NORMAL",
        "templateKey": "maintenance.lowStock",
        "title": "موجودی قطعه به حداقل رسید",
        "body": "موجودی یک قطعه‌ی انبار در حداقل یا کمتر است؛ لطفاً برای تأمین آن اقدام کنید.",
        "recipientSpec": {
            "type": "ROLE",
            "value": ["maintenanceManager", "maintenanceTechnician"],
        },
        # Operational alert: if the target role has no holders the
        # notification would be created for nobody, so fall back to admins.
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
    },
    # -- Scheduled procurement alerts (checkProcurementAlerts scan) ----------
    # A purchase request that has sat unbought past the limit for its
    # priority. Weekly-deterministic eventId, so the daily cron raises each
    # late request once a week rather than every morning.
    "purchaseRequisitionStale": {
        "notificationType": "procurement.requisitionStale",
        "category": "PROCUREMENT",
        "priority": "HIGH",
        "templateKey": "procurement.requisitionStale",
        "title": "درخواست خرید معطل مانده است",
        "body": "یک درخواست خرید بیش از مهلت مجاز اولویت خود بدون خرید مانده است؛ لطفاً پیگیری کنید.",
        # Recipients are resolved at the source (requester + buyers, with a
        # tenant-admin fallback) and carried on the payload, so the alert
        # still lands on a fresh install where nobody holds a buyer role.
        "recipientSpec": {"type": "USER", "value": "$payload.recipientIds"},
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "PROCUREMENT",
    },
    # The stock→purchase loop raised draft requests from low stock. These
    # are drafts: nothing has been committed, so this is NORMAL rather than
    # HIGH — it is a queue to review, not an escalation.
    "replenishmentRequisitionRaised": {
        "notificationType": "procurement.replenishmentRaised",
        "category": "PROCUREMENT",
        "priority": "NORMAL",
        "templateKey": "procurement.replenishmentRaised",
        "title": "درخواست خرید خودکار ایجاد شد",
        "body": "بر اساس کسری موجودی انبار، پیش‌نویس درخواست خرید ساخته شد؛ لطفاً بررسی و ثبت کنید.",
        "recipientSpec": {
            "type": "ROLE",
            "value": ["maintenanceManager"],
        },
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "PROCUREMENT",
    },
    # -- PM plan reminders (pmPlanReminders scan) — IN-APP ONLY ---------------
    # Recipients (the plan's responsible person + maintenance managers, with an
    # admin fallback) and the wording are resolved at the source and carried
    # on the payload. ``channels`` pins delivery to the in-site bell: these
    # reminders must never go out as SMS or e-mail.
    "pmPlanDueSoon": {
        "notificationType": "maintenance.pmPlanDueSoon",
        "category": "MAINTENANCE",
        "priority": "HIGH",
        "templateKey": "maintenance.pmPlanDueSoon",
        "title": "$payload.title",
        "body": "$payload.body",
        "recipientSpec": {"type": "USER", "value": "$payload.recipientIds"},
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
        "channels": ["IN_APP"],
    },
    "pmPlanOverdue": {
        "notificationType": "maintenance.pmPlanOverdue",
        "category": "MAINTENANCE",
        "priority": "URGENT",
        "templateKey": "maintenance.pmPlanOverdue",
        "title": "$payload.title",
        "body": "$payload.body",
        "recipientSpec": {"type": "USER", "value": "$payload.recipientIds"},
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
        "channels": ["IN_APP"],
    },
    "devicePmOverdue": {
        "notificationType": "maintenance.pmOverdue",
        "category": "MAINTENANCE",
        "priority": "URGENT",
        "templateKey": "maintenance.pmOverdue",
        "title": "سررسید نگهداری پیشگیرانه گذشته است",
        "body": "موعد نگهداری پیشگیرانه یک دستگاه سپری شده و اقدام فوری لازم است.",
        "recipientSpec": {
            "type": "ROLE",
            "value": ["maintenanceTechnician", "maintenanceManager"],
        },
        # Operational alert: if the target role has no holders the
        # notification would be created for nobody, so fall back to admins.
        "fallbackRecipientSpec": {"type": "TENANT_ADMIN"},
        "sourceType": "MAINTENANCE",
    },
}


def _resolveToken(token: Any, payload: dict[str, Any]) -> Any:
    """``$payload.<field>`` indirection — routes stay data-only."""
    if isinstance(token, str) and token.startswith("$payload."):
        return payload.get(token.split("$payload.", 1)[1], "")
    return token


def _resolveSpec(spec: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    resolved = {}
    for key, value in spec.items():
        if isinstance(value, (list, tuple)):
            resolved[key] = [_resolveToken(item, payload) for item in value]
        else:
            resolved[key] = _resolveToken(value, payload)
    return resolved


def makeNotificationHandler(route: dict[str, Any]) -> Callable[[DomainEvent], None]:
    """Builds the §30 consumer for one routed event."""

    def handleNotificationEvent(event: DomainEvent) -> None:
        from apps.notifications.application.commands.notificationCommands import (
            CreateNotificationCommand,
        )
        from apps.notifications.infrastructure.container import container

        payload = dict(event.payload or {})
        command = CreateNotificationCommand(
            tenantId=event.tenantId,
            recipientSpec=_resolveSpec(route.get("recipientSpec", {}), payload),
            fallbackRecipientSpec=_resolveSpec(route.get("fallbackRecipientSpec", {}), payload),
            eventType=event.name,
            eventId=str(
                payload.get("eventId")
                or payload.get("messageId")
                or payload.get("meetingId")
                or payload.get("callId")
                or payload.get("letterId")
                or payload.get("recordingId")
                or (
                    f"{event.name}:{payload.get('workOrderId')}:{event.occurredAt.isoformat()}"
                    if payload.get("workOrderId")
                    else f"{event.name}:{event.occurredAt.isoformat()}"
                )
            ),
            notificationType=route["notificationType"],
            category=route["category"],
            priority=route.get("priority", "NORMAL"),
            title=str(
                _resolveToken(route.get("title", route["notificationType"]), payload)
                or route["notificationType"]
            ),
            body=str(_resolveToken(route.get("body", ""), payload) or ""),
            sourceType=route.get("sourceType", event.name),
            sourceId=str(
                payload.get("sourceId")
                or payload.get("meetingId")
                or payload.get("callId")
                or payload.get("messageId")
                or payload.get("letterId")
                or payload.get("workOrderId")
                or ""
            ),
            data={
                "templateKey": route.get("templateKey", ""),
                "actionUrl": route.get("actionUrl", ""),
                **{
                    key: value
                    for key, value in payload.items()
                    if isinstance(value, (str, int, float, bool))
                },
                # A route may pin its delivery channels (e.g. in-app only).
                **({"channelsOverride": list(route["channels"])} if route.get("channels") else {}),
            },
            templateKey=route.get("templateKey", ""),
            correlationId=event.correlationId,
            causationId=event.name,  # §46 tracing chain
        )
        try:
            container.createNotificationService().execute(command)
        except Exception:  # noqa: BLE001 — consumer must never break the dispatcher
            logger.exception(
                "Notification consumer failed",
                extra={"eventName": event.name, "tenantId": str(event.tenantId)},
            )

    return handleNotificationEvent


def notificationEventRoutes() -> dict[str, dict[str, Any]]:
    from django.conf import settings

    configured = getattr(settings, "NOTIFICATION_EVENT_ROUTES", None)
    if configured is not None:
        return dict(configured)
    return dict(DEFAULT_EVENT_ROUTES)


def registerNotificationSubscriptions() -> int:
    """Idempotent §30 wiring on the shared dispatcher."""
    dispatcher = defaultEventDispatcher()
    registered = 0
    for eventName, route in notificationEventRoutes().items():
        handler = makeNotificationHandler(route)
        handlerName = f"notifications.{eventName}"
        existing = dispatcher.handlers.get(eventName, [])
        if any(getattr(item, "__name__", "") == handlerName for item in existing):
            continue
        handler.__name__ = handlerName
        dispatcher.subscribe(eventName, handler)
        registered += 1
    return registered
