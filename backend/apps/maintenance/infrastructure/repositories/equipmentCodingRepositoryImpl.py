"""Persistence for the equipment-coding catalogue.

Django lives here and nowhere above; everything handed upwards is a plain
dict so the coding rules never see an ORM row.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from apps.maintenance.domain.services.equipmentCodeRules import (
    SEGMENT_UNIT,
    parseEquipmentCode,
)
from apps.maintenance.infrastructure.models import DeviceModel, EquipmentCodeSegmentModel


def _segmentDict(row: EquipmentCodeSegmentModel) -> dict:
    return {
        "id": str(row.id),
        "segment": row.segment,
        "code": row.code,
        "name": row.name,
        "groupName": row.groupName,
        "sortOrder": row.sortOrder,
    }


class EquipmentCodingRepositoryDjango:
    """Unit and device-type codes, plus the device codes already issued."""

    def _live(self, tenantId: uuid.UUID):  # noqa: ANN202
        return EquipmentCodeSegmentModel.objects.filter(tenantId=tenantId, deletedAt__isnull=True)

    # -- catalogue ----------------------------------------------------------------
    def hasCatalogue(self, tenantId: uuid.UUID) -> bool:
        return self._live(tenantId).exists()

    def listSegments(self, tenantId: uuid.UUID) -> list[dict]:
        rows = self._live(tenantId).order_by("segment", "sortOrder", "code")
        return [_segmentDict(row) for row in rows]

    def getSegment(self, tenantId: uuid.UUID, segmentId: uuid.UUID) -> dict | None:
        row = self._live(tenantId).filter(id=segmentId).first()
        return None if row is None else _segmentDict(row)

    def findByCode(self, tenantId: uuid.UUID, segment: str, code: str) -> dict | None:
        row = self._live(tenantId).filter(segment=segment, code=code).first()
        return None if row is None else _segmentDict(row)

    def saveSegment(self, tenantId: uuid.UUID, values: dict, now: datetime) -> dict:
        segmentId = values.get("id")
        if segmentId:
            row = self._live(tenantId).get(id=segmentId)
            row.code = values["code"]
            row.name = values["name"]
            row.groupName = values.get("groupName", "")
            row.sortOrder = int(values.get("sortOrder", row.sortOrder) or 0)
            row.updatedAt = now
            row.save()
            return _segmentDict(row)
        sortOrder = values.get("sortOrder")
        if sortOrder in (None, ""):
            # New entries go to the end of their list.
            last = self._live(tenantId).filter(segment=values["segment"]).order_by("-sortOrder").first()
            sortOrder = (last.sortOrder + 1) if last is not None else 0
        row = EquipmentCodeSegmentModel.objects.create(
            tenantId=tenantId,
            segment=values["segment"],
            code=values["code"],
            name=values["name"],
            groupName=values.get("groupName", ""),
            sortOrder=int(sortOrder),
            createdAt=now,
        )
        return _segmentDict(row)

    def deleteSegment(self, tenantId: uuid.UUID, segmentId: uuid.UUID, now: datetime) -> bool:
        return bool(self._live(tenantId).filter(id=segmentId).update(deletedAt=now, updatedAt=now))

    def seedMissing(self, tenantId: uuid.UUID, rows: list[dict], now: datetime) -> int:
        """Insert every default entry the tenant does not already have."""
        existing = set(self._live(tenantId).values_list("segment", "code"))
        fresh = [
            EquipmentCodeSegmentModel(tenantId=tenantId, createdAt=now, **row)
            for row in rows
            if (row["segment"], row["code"]) not in existing
        ]
        EquipmentCodeSegmentModel.objects.bulk_create(fresh)
        return len(fresh)

    # -- issued device codes -------------------------------------------------------
    def deviceCodesStartingWith(self, tenantId: uuid.UUID, prefix: str) -> list[str]:
        return list(
            DeviceModel.objects.filter(
                tenantId=tenantId, deletedAt__isnull=True, code__istartswith=prefix
            ).values_list("code", flat=True)
        )

    def countDevicesUsing(self, tenantId: uuid.UUID, segment: str, code: str) -> int:
        """How many live devices carry ``code`` in the ``segment`` position.

        A coarse ``icontains`` narrows the rows in SQL; the exact position is
        checked in Python so ``-VI-`` inside a device-type never false-matches.
        """
        candidates = DeviceModel.objects.filter(
            tenantId=tenantId, deletedAt__isnull=True, code__icontains=f"-{code}-"
        ).values_list("code", flat=True)
        count = 0
        for candidate in candidates:
            parts = parseEquipmentCode(candidate)
            if parts is None:
                continue
            value = parts.unit if segment == SEGMENT_UNIT else parts.deviceType
            if value == code:
                count += 1
        return count
