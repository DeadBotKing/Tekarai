"""Equipment coding (کدگذاری تجهیزات) use cases.

The tag ``ساختمان-واحد-خط-شناسه-شمارنده`` (e.g. ``1-VI-01-FILL-01``) is built
from two tenant catalogues (units, device types) and three free numbers. This
module owns the catalogue CRUD, the "next free counter" suggestion that the
registration form calls, and :func:`enforceEquipmentCode` — the single check
that :class:`RegisterDeviceUseCase` runs before a device is created.

Messages are Persian because they are shown verbatim in the plant UI.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from apps.maintenance.application.services.tenantResolver import resolveTenantId
from apps.maintenance.application.useCases.registryUseCases import (
    PERMISSION_REGISTRY_MANAGE,
    PERMISSION_REGISTRY_VIEW,
)
from apps.maintenance.domain.services.equipmentCodeRules import (
    CODE_TEMPLATE,
    SEGMENT_DEVICE_TYPE,
    SEGMENT_LENGTHS,
    SEGMENT_UNIT,
    SEGMENTS,
    EquipmentCodeError,
    EquipmentCodeParts,
    buildParts,
    defaultCatalogue,
    nextCounter,
    normaliseSegmentCode,
    parseEquipmentCode,
    usedCounters,
)
from apps.sharedKernel.application.useCase import AUDIT_CREATE, AUDIT_DELETE, AUDIT_UPDATE, UseCase
from apps.sharedKernel.domain.errors import (
    BusinessRuleViolationError,
    DuplicateBusinessCodeError,
    EntityNotFoundError,
    ValidationFailedError,
)

#: Business-rule ids surfaced in error details.
RULE_CODE_IN_USE = "BR-EQC-001"
RULE_COUNTERS_EXHAUSTED = "BR-EQC-002"

SEGMENT_LABELS = {SEGMENT_UNIT: "واحد", SEGMENT_DEVICE_TYPE: "شناسه دستگاه"}

_FIELD_MESSAGES = {
    "building": "کد ساختمان باید یک رقم (۰ تا ۹) باشد.",
    "line": "کد خط باید عددی بین 01 تا 99 باشد.",
    "counter": "شمارنده دستگاه باید عددی بین 01 تا 99 باشد.",
    "segment": "نوع بخش کد نامعتبر است.",
}


def _validationFrom(error: EquipmentCodeError, segment: str = "") -> ValidationFailedError:
    """Translate a pure-rule failure into a Persian, field-addressed 422."""
    field = error.field
    lettered = segment if field == "code" else field
    if lettered in SEGMENT_LENGTHS:
        message = (
            f"کد {SEGMENT_LABELS[lettered]} باید دقیقاً {SEGMENT_LENGTHS[lettered]} "
            "حرف لاتین (A تا Z) باشد."
        )
    else:
        message = _FIELD_MESSAGES.get(field, str(error))
    return ValidationFailedError(message, fieldErrors={field: message})


def _safeBuildParts(
    building: object, unit: object, line: object, deviceType: object, counter: object = 1
) -> EquipmentCodeParts:
    try:
        return buildParts(building, unit, line, deviceType, counter)
    except EquipmentCodeError as error:
        raise _validationFrom(error) from error


def _assertInCatalogue(repository, tenantId: uuid.UUID, parts: EquipmentCodeParts) -> None:  # noqa: ANN001
    if repository.findByCode(tenantId, SEGMENT_UNIT, parts.unit) is None:
        message = f"واحد «{parts.unit}» در کدگذاری تعریف نشده است."
        raise ValidationFailedError(message, fieldErrors={"unit": message})
    if repository.findByCode(tenantId, SEGMENT_DEVICE_TYPE, parts.deviceType) is None:
        message = f"شناسه دستگاه «{parts.deviceType}» در کدگذاری تعریف نشده است."
        raise ValidationFailedError(message, fieldErrors={"deviceType": message})


def enforceEquipmentCode(repository, tenantId: uuid.UUID, rawCode: str) -> str:  # noqa: ANN001
    """Return the canonical code a new device must be stored under.

    A tenant that has not adopted the coding standard (empty catalogue) keeps
    free-form codes, so existing installations and integrations are unharmed.
    Once the catalogue exists, every new device must carry a well-formed tag
    whose unit and device type are in it.
    """
    code = (rawCode or "").strip()
    if repository is None or not repository.hasCatalogue(tenantId):
        return code
    parts = parseEquipmentCode(code)
    if parts is None:
        message = (
            "کد تجهیز باید به شکل ساختمان-واحد-خط-شناسه-شمارنده باشد؛ "
            "مثلاً 1-VI-01-FILL-01."
        )
        raise ValidationFailedError(message, fieldErrors={"code": message})
    if parts.line == "00" or parts.counter == "00":
        message = "خط و شمارنده دستگاه از 01 شروع می‌شوند."
        raise ValidationFailedError(message, fieldErrors={"code": message})
    _assertInCatalogue(repository, tenantId, parts)
    return parts.render()


# =====================================================================================
# Commands / queries
# =====================================================================================
@dataclass(frozen=True)
class CatalogueQuery:
    pass


@dataclass(frozen=True)
class SaveSegmentCommand:
    segment: str
    code: str
    name: str
    id: str = ""
    groupName: str = ""
    sortOrder: int | None = None


@dataclass(frozen=True)
class DeleteSegmentCommand:
    id: str


@dataclass(frozen=True)
class SeedDefaultsCommand:
    pass


@dataclass(frozen=True)
class SuggestCodeQuery:
    building: str = ""
    unit: str = ""
    line: str = ""
    deviceType: str = ""


# =====================================================================================
# Base
# =====================================================================================
class EquipmentCodingUseCaseBase(UseCase):
    def __init__(
        self,
        *,
        codingRepository,  # noqa: ANN001 — protocol, injected by the container
        unitOfWork,  # noqa: ANN001
        auditRecorder,  # noqa: ANN001
        eventDispatcher,  # noqa: ANN001
        permissionGate,  # noqa: ANN001
        clock,  # noqa: ANN001
    ) -> None:
        super().__init__(unitOfWork, auditRecorder, eventDispatcher, permissionGate, clock)
        self.codingRepository = codingRepository


# =====================================================================================
# Reads
# =====================================================================================
class GetEquipmentCodingCatalogueUseCase(EquipmentCodingUseCaseBase):
    """The whole standard: template, units and device types."""

    requiredAction = PERMISSION_REGISTRY_VIEW

    def perform(self, query: CatalogueQuery) -> dict:
        tenantId = resolveTenantId("")
        rows = self.codingRepository.listSegments(tenantId)
        return {
            "template": CODE_TEMPLATE,
            "separator": "-",
            "parts": [
                {"key": "building", "label": "ساختمان", "length": 1, "kind": "digit"},
                {"key": "unit", "label": "واحد", "length": 2, "kind": "catalogue"},
                {"key": "line", "label": "خط", "length": 2, "kind": "number"},
                {"key": "deviceType", "label": "شناسه دستگاه", "length": 4, "kind": "catalogue"},
                {"key": "counter", "label": "شمارنده دستگاه", "length": 2, "kind": "number"},
            ],
            "enforced": bool(rows),
            "units": [row for row in rows if row["segment"] == SEGMENT_UNIT],
            "deviceTypes": [row for row in rows if row["segment"] == SEGMENT_DEVICE_TYPE],
        }


class SuggestEquipmentCodeUseCase(EquipmentCodingUseCaseBase):
    """Next free counter for building/unit/line/device type, and the full tag."""

    requiredAction = PERMISSION_REGISTRY_VIEW

    def perform(self, query: SuggestCodeQuery) -> dict:
        tenantId = resolveTenantId("")
        parts = _safeBuildParts(query.building, query.unit, query.line, query.deviceType, 1)
        _assertInCatalogue(self.codingRepository, tenantId, parts)
        existing = self.codingRepository.deviceCodesStartingWith(tenantId, parts.prefix)
        counter = nextCounter(existing, parts.prefix)
        if counter is None:
            raise BusinessRuleViolationError(
                "هر ۹۹ شمارنده این ترکیب (ساختمان/واحد/خط/شناسه) استفاده شده است.",
                ruleId=RULE_COUNTERS_EXHAUSTED,
            )
        used = sorted(usedCounters(existing, parts.prefix))
        return {
            "prefix": parts.prefix,
            "counter": f"{counter:02d}",
            "code": parts.prefix + f"{counter:02d}",
            "usedCounters": [f"{value:02d}" for value in used],
        }


# =====================================================================================
# Writes
# =====================================================================================
class SaveEquipmentCodeSegmentUseCase(EquipmentCodingUseCaseBase):
    """Add or rename one unit / device-type entry."""

    requiredAction = PERMISSION_REGISTRY_MANAGE

    def validateCommand(self, command: SaveSegmentCommand) -> None:
        if command.segment not in SEGMENTS:
            message = _FIELD_MESSAGES["segment"]
            raise ValidationFailedError(message, fieldErrors={"segment": message})
        if not command.name.strip():
            message = "نام الزامی است."
            raise ValidationFailedError(message, fieldErrors={"name": message})

    def perform(self, command: SaveSegmentCommand) -> dict:
        tenantId = resolveTenantId("")
        now = self.clock.nowUtc()
        try:
            code = normaliseSegmentCode(command.segment, command.code)
        except EquipmentCodeError as error:
            raise _validationFrom(error, command.segment) from error

        current = None
        if command.id:
            current = self.codingRepository.getSegment(tenantId, uuid.UUID(command.id))
            if current is None:
                raise EntityNotFoundError("مورد کدگذاری پیدا نشد.")
            if current["segment"] != command.segment:
                message = "نوع بخش یک مورد موجود قابل تغییر نیست."
                raise ValidationFailedError(message, fieldErrors={"segment": message})
            if current["code"] != code:
                used = self.codingRepository.countDevicesUsing(tenantId, command.segment, current["code"])
                if used:
                    raise BusinessRuleViolationError(
                        f"کد «{current['code']}» روی {used} دستگاه ثبت شده و قابل تغییر نیست؛ "
                        "فقط نامش را می‌توانید عوض کنید.",
                        ruleId=RULE_CODE_IN_USE,
                    )

        clash = self.codingRepository.findByCode(tenantId, command.segment, code)
        if clash is not None and clash["id"] != command.id:
            raise DuplicateBusinessCodeError(
                f"کد «{code}» قبلاً برای «{clash['name']}» تعریف شده است."
            )

        saved = self.codingRepository.saveSegment(
            tenantId,
            {
                "id": command.id or None,
                "segment": command.segment,
                "code": code,
                "name": command.name.strip(),
                "groupName": command.groupName.strip(),
                "sortOrder": command.sortOrder,
            },
            now,
        )
        self.audit(
            AUDIT_UPDATE if command.id else AUDIT_CREATE,
            resourceType="EquipmentCodeSegment",
            resourceId=saved["id"],
            tenantId=tenantId,
            after=saved,
        )
        return saved


class DeleteEquipmentCodeSegmentUseCase(EquipmentCodingUseCaseBase):
    """Remove an entry — refused while any device still carries it."""

    requiredAction = PERMISSION_REGISTRY_MANAGE

    def perform(self, command: DeleteSegmentCommand) -> dict:
        tenantId = resolveTenantId("")
        now = self.clock.nowUtc()
        current = self.codingRepository.getSegment(tenantId, uuid.UUID(command.id))
        if current is None:
            raise EntityNotFoundError("مورد کدگذاری پیدا نشد.")
        used = self.codingRepository.countDevicesUsing(tenantId, current["segment"], current["code"])
        if used:
            raise BusinessRuleViolationError(
                f"کد «{current['code']}» روی {used} دستگاه ثبت شده و قابل حذف نیست.",
                ruleId=RULE_CODE_IN_USE,
            )
        self.codingRepository.deleteSegment(tenantId, uuid.UUID(command.id), now)
        self.audit(
            AUDIT_DELETE,
            resourceType="EquipmentCodeSegment",
            resourceId=command.id,
            tenantId=tenantId,
            before=current,
        )
        return {"id": command.id, "deleted": True}


class SeedEquipmentCodingDefaultsUseCase(EquipmentCodingUseCaseBase):
    """Load the plant coding sheet; entries the tenant already has are kept."""

    requiredAction = PERMISSION_REGISTRY_MANAGE

    def perform(self, command: SeedDefaultsCommand) -> dict:
        tenantId = resolveTenantId("")
        added = self.codingRepository.seedMissing(tenantId, defaultCatalogue(), self.clock.nowUtc())
        if added:
            self.audit(
                AUDIT_CREATE,
                resourceType="EquipmentCodeSegment",
                resourceId="defaults",
                tenantId=tenantId,
                after={"added": added},
            )
        return {"added": added}
