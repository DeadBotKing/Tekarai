"""In-site PM plan reminders — ``python manage.py sendPmPlanReminders``.

Scans the PM plans on every device profile and raises in-app notifications for
plans due within ``--lead-days`` days, due today, or overdue. Idempotent per
plan cycle, so it is safe to run every hour (the Windows update package
registers the scheduled task «Tekarai-PM-Reminders» for that).

Usage:
    python manage.py sendPmPlanReminders [--tenant <uuid>] [--lead-days 3] [--dry-run]
"""

from __future__ import annotations

import json
import uuid

from django.core.management.base import BaseCommand


class Command(BaseCommand):
    help = "Raise in-site reminders for due-soon / due-today / overdue PM plans."

    def add_arguments(self, parser) -> None:  # noqa: ANN001 — Django contract
        parser.add_argument("--tenant", default="", help="Tenant id (default: every tenant with plans).")
        parser.add_argument("--lead-days", type=int, default=3)
        parser.add_argument("--dry-run", action="store_true", help="Report only; notify nobody.")

    def handle(self, *args, **options) -> None:  # noqa: ANN002, ANN003
        from apps.maintenance.application.services.pmPlanReminders import scanPmPlanReminders
        from apps.maintenance.infrastructure.models import PmPlanModel

        if options["tenant"]:
            tenantIds = [uuid.UUID(options["tenant"])]
        else:
            tenantIds = sorted(
                set(
                    PmPlanModel.objects.filter(deletedAt__isnull=True)
                    .order_by()
                    .values_list("tenantId", flat=True)
                ),
                key=str,
            )
        for tenantId in tenantIds:
            run = scanPmPlanReminders(
                tenantId, leadDays=options["lead_days"], dispatch=not options["dry_run"]
            )
            self.stdout.write(
                json.dumps(
                    {
                        "tenantId": str(tenantId),
                        "asOf": run.asOf,
                        "scanned": run.scanned,
                        "dueSoon": run.dueSoon,
                        "today": run.today,
                        "overdue": run.overdue,
                        "dryRun": bool(options["dry_run"]),
                    },
                    ensure_ascii=False,
                )
            )
            for item in run.items:
                self.stdout.write(
                    f"  [{item.kind}] {item.deviceCode} | {item.title} | {item.dueOn}"
                    f" | {item.responsibleName or '-'} | recipients={item.recipients}"
                )
        self.stdout.write("PM_PLAN_REMINDERS_DONE")
