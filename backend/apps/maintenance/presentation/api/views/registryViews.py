"""Equipment-registry and analytics API views (Phase 26) — HTTP orchestration only."""

from __future__ import annotations

import dataclasses
from typing import Any

from django.http import HttpResponse
from django.utils.http import content_disposition_header
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.maintenance.application.useCases.equipmentLifecycleUseCases import (
    GetDeviceLifecycleAnalysisQuery,
    SuggestRepairScopeCommand,
)
from apps.maintenance.application.useCases.pmScheduleUseCases import GetPmScheduleQuery
from apps.maintenance.application.useCases.registryUseCases import (
    DeleteLocationCommand,
    DeletePersonnelCommand,
    DeletePmPlanCommand,
    GetDeviceAnalyticsQuery,
    GetDeviceProfileQuery,
    GetFleetAnalyticsQuery,
    GetPartUsageReportQuery,
    ListLocationsQuery,
    ListPersonnelQuery,
    RecordClosureDetailsCommand,
    RecordPmExecutionCommand,
    RemoveBomItemCommand,
    SaveAssignmentsCommand,
    SaveBomItemCommand,
    SaveLocationCommand,
    SavePersonnelCommand,
    SavePmPlanCommand,
    SaveSpecificationsCommand,
    UpdateNameplateCommand,
)
from apps.maintenance.infrastructure import container
from apps.maintenance.presentation.api.serializers.registrySerializers import (
    CloseWorkOrderDetailsSerializer,
    RecordPmExecutionSerializer,
    SaveAssignmentsSerializer,
    SaveBomItemSerializer,
    SaveLocationSerializer,
    SavePersonnelSerializer,
    SavePmPlanSerializer,
    SaveSpecificationsSerializer,
    SuggestRepairScopeSerializer,
    UpdateDeviceNameplateSerializer,
)
from apps.sharedKernel.presentation.api.authentication import BearerSessionAuthentication
from apps.sharedKernel.presentation.api.idempotency import IdempotencyMixin
from apps.sharedKernel.presentation.api.permissions import IsAuthenticated
from apps.sharedKernel.presentation.api.response import successEnvelope


def asDict(dto: Any) -> dict[str, Any]:
    return dataclasses.asdict(dto)


def _nudgePmReminders() -> None:
    """Hourly-throttled in-site PM reminder scan, piggy-backing on PM screens."""
    try:
        from apps.maintenance.application.services.pmPlanReminders import (
            maybeScanPmPlanReminders,
        )
        from apps.maintenance.application.services.tenantResolver import resolveTenantId

        maybeScanPmPlanReminders(resolveTenantId(""))
    except Exception:  # noqa: BLE001,S110 — never let a reminder break the page
        pass


def _triggerFields(data: dict[str, Any]) -> dict[str, str]:
    """PM trigger fields, shared by the create and update call sites."""
    return {
        "triggerType": str(data["triggerType"]),
        "metricType": str(data["metricType"]),
        "metricInterval": str(data["metricInterval"]),
        "thresholdOperator": str(data["thresholdOperator"]),
        "thresholdValue": str(data["thresholdValue"]),
        "warningValue": str(data["warningValue"]),
        "metricUnit": str(data["metricUnit"]),
        "sensorKey": str(data["sensorKey"]),
    }


class RegistryView(APIView):
    authentication_classes = [BearerSessionAuthentication]
    permission_classes = [IsAuthenticated]


# =====================================================================================
# PM schedule calendar (Phase 27)
# =====================================================================================
class PmScheduleView(RegistryView):
    """Cross-device upcoming-PM feed consumed by the maintenance calendar page.

    JSON by default; ``?export=csv|xlsx|pdf`` streams the same rows as a
    Persian-labelled download (Phase 28).
    """

    def get(self, request: Request) -> Response | HttpResponse:
        _nudgePmReminders()
        include = {
            part.strip()
            for part in str(request.query_params.get("include", "")).split(",")
            if part.strip()
        }
        items = container.getPmScheduleUseCase().execute(
            GetPmScheduleQuery(
                fromDate=str(request.query_params.get("fromDate", "")).strip(),
                toDate=str(request.query_params.get("toDate", "")).strip(),
                discipline=str(request.query_params.get("discipline", "")).strip(),
                includeProjected="projected" in include,
                includeExecutions="executions" in include,
            )
        )
        exportFormat = str(request.query_params.get("export", "")).strip().lower()
        if exportFormat in ("csv", "xlsx", "pdf"):
            from apps.maintenance.presentation.api.reports.listExporters import (
                EXPORT_CONTENT_TYPES,
                buildPmScheduleExport,
            )

            content = buildPmScheduleExport(items, exportFormat)
            response = HttpResponse(content, content_type=EXPORT_CONTENT_TYPES[exportFormat])
            response["Content-Disposition"] = content_disposition_header(
                as_attachment=True, filename=f"pm-schedule.{exportFormat}"
            )
            return response
        return Response(successEnvelope([asDict(item) for item in items]))


# =====================================================================================
# Locations
# =====================================================================================
class LocationListView(IdempotencyMixin, RegistryView):
    def get(self, request: Request) -> Response:
        dto = container.listLocationsUseCase().execute(
            ListLocationsQuery(search=str(request.query_params.get("search", "")).strip())
        )
        return Response(successEnvelope([asDict(item) for item in dto.items], meta=dto.asMeta()))

    def post(self, request: Request) -> Response:
        serializer = SaveLocationSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        dto = container.saveLocationUseCase().execute(
            SaveLocationCommand(
                code=str(serializer.validated_data["code"]),
                name=str(serializer.validated_data["name"]),
                kind=str(serializer.validated_data["kind"]),
                parentId=str(serializer.validated_data["parentId"]),
                note=str(serializer.validated_data["note"]),
            )
        )
        return Response(successEnvelope(asDict(dto)), status=201)


class LocationDetailView(RegistryView):
    def patch(self, request: Request, locationId: str) -> Response:
        serializer = SaveLocationSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        dto = container.saveLocationUseCase().execute(
            SaveLocationCommand(
                locationId=str(locationId),
                code=str(serializer.validated_data["code"]),
                name=str(serializer.validated_data["name"]),
                kind=str(serializer.validated_data["kind"]),
                parentId=str(serializer.validated_data["parentId"]),
                note=str(serializer.validated_data["note"]),
            )
        )
        return Response(successEnvelope(asDict(dto)))

    def delete(self, request: Request, locationId: str) -> Response:
        payload = container.deleteLocationUseCase().execute(
            DeleteLocationCommand(locationId=str(locationId))
        )
        return Response(successEnvelope(payload))


# =====================================================================================
# Personnel
# =====================================================================================
class PersonnelListView(IdempotencyMixin, RegistryView):
    def get(self, request: Request) -> Response:
        dto = container.listPersonnelUseCase().execute(
            ListPersonnelQuery(
                search=str(request.query_params.get("search", "")).strip(),
                specialty=str(request.query_params.get("specialty", "")).strip(),
            )
        )
        return Response(successEnvelope([asDict(item) for item in dto.items], meta=dto.asMeta()))

    def post(self, request: Request) -> Response:
        serializer = SavePersonnelSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.savePersonnelUseCase().execute(
            SavePersonnelCommand(
                personnelCode=str(data["personnelCode"]),
                fullName=str(data["fullName"]),
                specialty=str(data["specialty"]),
                unit=str(data["unit"]),
                phone=str(data["phone"]),
                shift=str(data["shift"]),
                skills=tuple(data["skills"]),
                certifications=tuple(data["certifications"]),
                active=bool(data["active"]),
                linkedUserId=str(data["linkedUserId"]),
            )
        )
        return Response(successEnvelope(asDict(dto)), status=201)


class PersonnelDetailView(RegistryView):
    def patch(self, request: Request, personnelId: str) -> Response:
        serializer = SavePersonnelSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.savePersonnelUseCase().execute(
            SavePersonnelCommand(
                personnelId=str(personnelId),
                personnelCode=str(data["personnelCode"]),
                fullName=str(data["fullName"]),
                specialty=str(data["specialty"]),
                unit=str(data["unit"]),
                phone=str(data["phone"]),
                shift=str(data["shift"]),
                skills=tuple(data["skills"]),
                certifications=tuple(data["certifications"]),
                active=bool(data["active"]),
                linkedUserId=str(data["linkedUserId"]),
            )
        )
        return Response(successEnvelope(asDict(dto)))

    def delete(self, request: Request, personnelId: str) -> Response:
        payload = container.deletePersonnelUseCase().execute(
            DeletePersonnelCommand(personnelId=str(personnelId))
        )
        return Response(successEnvelope(payload))


# =====================================================================================
# Device registry sections
# =====================================================================================
class DeviceProfileView(RegistryView):
    """The complete equipment file for one device."""

    def get(self, request: Request, deviceId: str) -> Response:
        dto = container.getDeviceProfileUseCase().execute(
            GetDeviceProfileQuery(
                deviceId=str(deviceId),
                fromDate=str(request.query_params.get("fromDate", "")).strip(),
                toDate=str(request.query_params.get("toDate", "")).strip(),
            )
        )
        return Response(successEnvelope(asDict(dto), meta=dto.asMeta()))


class DeviceNameplateView(RegistryView):
    def patch(self, request: Request, deviceId: str) -> Response:
        serializer = UpdateDeviceNameplateSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        payload = container.updateDeviceNameplateUseCase().execute(
            UpdateNameplateCommand(
                deviceId=str(deviceId),
                values={
                    key: value
                    for key, value in serializer.validated_data.items()
                    if key in request.data
                },
            )
        )
        return Response(successEnvelope(payload))


class DeviceSpecificationsView(RegistryView):
    def put(self, request: Request, deviceId: str) -> Response:
        serializer = SaveSpecificationsSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        items = container.saveSpecificationsUseCase().execute(
            SaveSpecificationsCommand(
                deviceId=str(deviceId),
                rows=tuple(dict(row) for row in serializer.validated_data["rows"]),
            )
        )
        return Response(successEnvelope([asDict(item) for item in items]))


class DevicePmPlanListView(IdempotencyMixin, RegistryView):
    def get(self, request: Request, deviceId: str) -> Response:
        items = container.listPmPlansUseCase().execute(
            GetDeviceProfileQuery(deviceId=str(deviceId))
        )
        return Response(successEnvelope([asDict(item) for item in items]))

    def post(self, request: Request, deviceId: str) -> Response:
        serializer = SavePmPlanSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.savePmPlanUseCase().execute(
            SavePmPlanCommand(
                deviceId=str(deviceId),
                title=str(data["title"]),
                discipline=str(data["discipline"]),
                description=str(data["description"]),
                checklist=tuple(data["checklist"]),
                frequencyEvery=int(data["frequencyEvery"]),
                frequencyUnit=str(data["frequencyUnit"]),
                estimatedMinutes=int(data["estimatedMinutes"]),
                responsibleName=str(data["responsibleName"]),
                active=bool(data["active"]),
                scheduleMode=str(data.get("scheduleMode", "interval")),
                startOn=str(data.get("startOn", "")).strip(),
                responsiblePersonnelId=str(data.get("responsiblePersonnelId", "")).strip(),
                **_triggerFields(data),
            )
        )
        return Response(successEnvelope(asDict(dto)), status=201)


class PmPlanDetailView(RegistryView):
    def patch(self, request: Request, planId: str) -> Response:
        serializer = SavePmPlanSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.savePmPlanUseCase().execute(
            SavePmPlanCommand(
                planId=str(planId),
                title=str(data["title"]),
                discipline=str(data["discipline"]),
                description=str(data["description"]),
                checklist=tuple(data["checklist"]),
                frequencyEvery=int(data["frequencyEvery"]),
                frequencyUnit=str(data["frequencyUnit"]),
                estimatedMinutes=int(data["estimatedMinutes"]),
                responsibleName=str(data["responsibleName"]),
                active=bool(data["active"]),
                scheduleMode=str(data.get("scheduleMode", "interval")),
                startOn=str(data.get("startOn", "")).strip(),
                responsiblePersonnelId=str(data.get("responsiblePersonnelId", "")).strip(),
                **_triggerFields(data),
            )
        )
        return Response(successEnvelope(asDict(dto)))

    def delete(self, request: Request, planId: str) -> Response:
        payload = container.deletePmPlanUseCase().execute(DeletePmPlanCommand(planId=str(planId)))
        return Response(successEnvelope(payload))


class PmPlanExecutionView(IdempotencyMixin, RegistryView):
    def post(self, request: Request, planId: str) -> Response:
        serializer = RecordPmExecutionSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.recordPmExecutionUseCase().execute(
            RecordPmExecutionCommand(
                planId=str(planId),
                performedOn=str(data["performedOn"]),
                performedByName=str(data["performedByName"]),
                durationMinutes=int(data["durationMinutes"]),
                findings=str(data["findings"]),
                meterValue=str(data["meterValue"]),
                checklistResults=tuple(dict(row) for row in data.get("checklistResults", [])),
                performedByPersonnelId=str(data.get("performedByPersonnelId", "")).strip(),
                startTime=str(data.get("startTime", "")).strip(),
                endTime=str(data.get("endTime", "")).strip(),
            )
        )
        return Response(successEnvelope(asDict(dto)), status=201)


class DeviceBomView(IdempotencyMixin, RegistryView):
    def post(self, request: Request, deviceId: str) -> Response:
        serializer = SaveBomItemSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.saveBomItemUseCase().execute(
            SaveBomItemCommand(
                deviceId=str(deviceId),
                partId=str(data["partId"]),
                position=str(data["position"]),
                standardQuantity=str(data["standardQuantity"]),
                note=str(data["note"]),
            )
        )
        return Response(successEnvelope(asDict(dto)), status=201)


class DeviceBomItemView(RegistryView):
    def delete(self, request: Request, deviceId: str, partId: str) -> Response:
        payload = container.removeBomItemUseCase().execute(
            RemoveBomItemCommand(deviceId=str(deviceId), partId=str(partId))
        )
        return Response(successEnvelope(payload))


class DeviceAssignmentsView(RegistryView):
    def put(self, request: Request, deviceId: str) -> Response:
        serializer = SaveAssignmentsSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        items = container.saveAssignmentsUseCase().execute(
            SaveAssignmentsCommand(
                deviceId=str(deviceId),
                rows=tuple(dict(row) for row in serializer.validated_data["rows"]),
            )
        )
        return Response(successEnvelope([asDict(item) for item in items]))


# =====================================================================================
# Analytics
# =====================================================================================
class DeviceAnalyticsView(RegistryView):
    def get(self, request: Request, deviceId: str) -> Response:
        dto = container.getDeviceAnalyticsUseCase().execute(
            GetDeviceAnalyticsQuery(
                deviceId=str(deviceId),
                fromDate=str(request.query_params.get("fromDate", "")).strip(),
                toDate=str(request.query_params.get("toDate", "")).strip(),
            )
        )
        return Response(successEnvelope(asDict(dto), meta=dto.asMeta()))


class DeviceLifecycleAnalysisView(RegistryView):
    """Read-only advisory lifecycle analysis for one device."""

    def get(self, request: Request, deviceId: str) -> Response:
        language = str(request.query_params.get("language", "fa")).strip().lower()
        dto = container.getDeviceLifecycleAnalysisUseCase().execute(
            GetDeviceLifecycleAnalysisQuery(deviceId=str(deviceId), language=language)
        )
        return Response(successEnvelope(asDict(dto)))


class WorkOrderRepairScopeSuggestionView(RegistryView):
    """Return explainable evidence; the suggestion is never persisted here."""

    def post(self, request: Request, workOrderId: str) -> Response:
        serializer = SuggestRepairScopeSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        dto = container.suggestRepairScopeUseCase().execute(
            SuggestRepairScopeCommand(
                workOrderId=str(workOrderId),
                failureSymptom=str(data.get("failureSymptom", "")),
                rootCause=str(data.get("rootCause", "")),
                actionTaken=str(data.get("actionTaken", "")),
            )
        )
        return Response(successEnvelope(asDict(dto)))


class FleetAnalyticsView(RegistryView):
    def get(self, request: Request) -> Response:
        dto = container.getFleetAnalyticsUseCase().execute(
            GetFleetAnalyticsQuery(
                fromDate=str(request.query_params.get("fromDate", "")).strip(),
                toDate=str(request.query_params.get("toDate", "")).strip(),
                department=str(request.query_params.get("department", "")).strip(),
                criticality=str(request.query_params.get("criticality", "")).strip(),
                locationId=str(request.query_params.get("locationId", "")).strip(),
            )
        )
        return Response(successEnvelope(asDict(dto), meta=dto.asMeta()))


class PartUsageReportView(RegistryView):
    def get(self, request: Request, partId: str) -> Response:
        dto = container.getPartUsageReportUseCase().execute(
            GetPartUsageReportQuery(
                partId=str(partId),
                fromDate=str(request.query_params.get("fromDate", "")).strip(),
                toDate=str(request.query_params.get("toDate", "")).strip(),
            )
        )
        return Response(successEnvelope(asDict(dto), meta=dto.asMeta()))


class WorkOrderClosureView(RegistryView):
    def patch(self, request: Request, workOrderId: str) -> Response:
        serializer = CloseWorkOrderDetailsSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        payload = container.recordClosureDetailsUseCase().execute(
            RecordClosureDetailsCommand(
                workOrderId=str(workOrderId),
                values={
                    key: value
                    for key, value in serializer.validated_data.items()
                    if key in request.data
                },
            )
        )
        return Response(successEnvelope(payload))
