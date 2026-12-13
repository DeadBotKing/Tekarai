"""Equipment coding API views — HTTP orchestration only."""

from __future__ import annotations

from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.maintenance.application.useCases.equipmentCodingUseCases import (
    CatalogueQuery,
    DeleteSegmentCommand,
    SaveSegmentCommand,
    SeedDefaultsCommand,
    SuggestCodeQuery,
)
from apps.maintenance.infrastructure import container
from apps.sharedKernel.presentation.api.authentication import BearerSessionAuthentication
from apps.sharedKernel.presentation.api.permissions import IsAuthenticated
from apps.sharedKernel.presentation.api.response import successEnvelope


class EquipmentCodingBaseView(APIView):
    authentication_classes = [BearerSessionAuthentication]
    permission_classes = [IsAuthenticated]


def _text(source: object, key: str) -> str:
    value = source.get(key, "") if hasattr(source, "get") else ""
    return str(value or "").strip()


def _optionalInt(raw: object) -> int | None:
    if raw in (None, ""):
        return None
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return None


class EquipmentCodingCatalogueView(EquipmentCodingBaseView):
    """``GET equipment-coding`` — the template plus unit and device-type lists."""

    def get(self, request: Request) -> Response:
        payload = container.getEquipmentCodingCatalogueUseCase().execute(CatalogueQuery())
        return Response(successEnvelope(payload))


class EquipmentCodeSuggestView(EquipmentCodingBaseView):
    """``GET equipment-coding/suggest`` — next free counter and the full tag."""

    def get(self, request: Request) -> Response:
        params = request.query_params
        payload = container.suggestEquipmentCodeUseCase().execute(
            SuggestCodeQuery(
                building=_text(params, "building"),
                unit=_text(params, "unit"),
                line=_text(params, "line"),
                deviceType=_text(params, "deviceType"),
            )
        )
        return Response(successEnvelope(payload))


class EquipmentCodeSegmentListView(EquipmentCodingBaseView):
    """``POST equipment-coding/segments`` — add a unit or device type."""

    def post(self, request: Request) -> Response:
        body = request.data or {}
        payload = container.saveEquipmentCodeSegmentUseCase().execute(
            SaveSegmentCommand(
                segment=_text(body, "segment"),
                code=_text(body, "code"),
                name=_text(body, "name"),
                groupName=_text(body, "groupName"),
                sortOrder=_optionalInt(body.get("sortOrder")),
            )
        )
        return Response(successEnvelope(payload), status=201)


class EquipmentCodeSegmentDetailView(EquipmentCodingBaseView):
    """``PATCH|DELETE equipment-coding/segments/<uuid>``."""

    def patch(self, request: Request, segmentId: str) -> Response:
        body = request.data or {}
        payload = container.saveEquipmentCodeSegmentUseCase().execute(
            SaveSegmentCommand(
                id=str(segmentId),
                segment=_text(body, "segment"),
                code=_text(body, "code"),
                name=_text(body, "name"),
                groupName=_text(body, "groupName"),
                sortOrder=_optionalInt(body.get("sortOrder")),
            )
        )
        return Response(successEnvelope(payload))

    def delete(self, request: Request, segmentId: str) -> Response:
        payload = container.deleteEquipmentCodeSegmentUseCase().execute(
            DeleteSegmentCommand(id=str(segmentId))
        )
        return Response(successEnvelope(payload))


class EquipmentCodingSeedView(EquipmentCodingBaseView):
    """``POST equipment-coding/seed-defaults`` — load the plant coding sheet."""

    def post(self, request: Request) -> Response:
        payload = container.seedEquipmentCodingDefaultsUseCase().execute(SeedDefaultsCommand())
        return Response(successEnvelope(payload))
