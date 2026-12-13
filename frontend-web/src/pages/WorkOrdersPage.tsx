import { metricDetail } from "../shared/components/metricDetails";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useApiClient } from "../core/api/apiContext";
import { useLocalization } from "../core/localization/localizationContext";
import { formatJalali } from "../core/localization/jalali";
import type { TranslationKey } from "../core/localization/i18n";
import { PERMISSIONS } from "../core/permissions/permissionContext";
import { runtimeConfig } from "../app/configuration/runtimeConfig";
import { rowsToCsvBlob, triggerDownload } from "../core/files/downloadUtils";
import { MaintenanceAttachments } from "../features/maintenance/MaintenanceAttachments";
import { createMaintenanceService } from "../features/maintenance/maintenanceService";
import {
  createDemoEquipmentCodingService,
  createEquipmentCodingService,
} from "../features/maintenance/equipmentCodingService";
import { suggestRepairScopeLocally } from "../features/maintenance/repairScopeSuggestion";
import { reservationsForOrder } from "../features/maintenance/wave2";
import { closeReservation, listReservations, newId, saveReservation, syncReservationsFromServer } from "../features/maintenance/wave2Store";
import { FAILURE_TREE, formatFailureNote } from "../features/maintenance/wave1";
import { demoDevices, demoWorkOrders } from "../features/maintenance/maintenanceDemoData";
import type {
  LabourEntry,
  MaintenanceDepartment,
  MaintenanceDevice,
  Priority,
  RepairScope,
  RepairScopeSuggestion,
  SparePart,
  WorkOrder,
  WorkOrderCostSummary,
  WorkOrderPartUsage,
  WorkOrderHistoryEntry,
  WorkOrderStatus,
  WorkOrderType,
} from "../shared/types/domain";
import { PART_UNITS } from "../shared/types/domain";
import { DataTable, type DataTableColumn } from "../shared/components/DataTable";
import { Modal, Toast } from "../shared/components/overlays";
import {
  Avatar,
  Badge,
  Button,
  Card,
  MetricCard,
  PermissionGuard,
  SectionHeader,
  SelectInput,
  TextArea,
  TextInput,
} from "../shared/components/primitives";
import { JalaliDatePicker } from "../shared/components/JalaliDatePicker";
import { Icon } from "../shared/components/Icon";
import { taxonomyLabel } from "../core/localization/taxonomyLabel";
import { CreatableSelect } from "../shared/components/CreatableSelect";
import { QuickAddSelect } from "../shared/components/QuickAddSelect";
import {
  QuickDeviceModal,
  QuickPartModal,
  type QuickDeviceInput,
  type QuickPartInput,
} from "../shared/components/QuickCreateModals";
import { mergeOptions } from "../features/maintenance/optionCatalog";
import { useOptionalOffline } from "../core/offline/offlineContext";
import { isConnectivityFailure } from "../core/offline/offlineActions";
import { WorkTimerPanel } from "../features/maintenance/WorkTimerPanel";
import { ScannerModal } from "../features/scanning/ScannerModal";
import { QrLabelModal } from "../features/scanning/QrLabelModal";
import { formatNumber } from "../core/localization/format";
import { ContextSticker } from "../shared/components/ContextSticker";

const WO_STATUSES: WorkOrderStatus[] = [
  "submitted",
  "routed",
  "assigned",
  "inProgress",
  "onHold",
  "pendingApproval",
  "completed",
  "cancelled",
];
const WO_TYPES: WorkOrderType[] = ["corrective", "preventive", "inspection"];
const PRIORITIES: Priority[] = ["low", "normal", "high", "critical"];
type WorkOrderDetailSection = "overview" | "resources" | "attachments" | "activity";
const DEPARTMENTS: MaintenanceDepartment[] = [
  "general",
  "electrical",
  "mechanical",
  "facilities",
  "instrumentation",
];

// Allowed forward transitions mirror the backend WORK_ORDER_TRANSITIONS state machine.
const NEXT_STATUSES: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  submitted: ["routed", "assigned", "cancelled"],
  routed: ["assigned", "onHold", "cancelled"],
  assigned: ["inProgress", "onHold", "cancelled"],
  inProgress: ["onHold", "pendingApproval", "cancelled"],
  onHold: ["inProgress", "cancelled"],
  // Completion/return from pendingApproval happens only via the approve/reject
  // endpoints (which enforce the approve permission), never the public status route.
  pendingApproval: ["cancelled"],
  completed: [],
  cancelled: [],
};

const statusTone = (
  status: WorkOrderStatus,
): "success" | "info" | "warning" | "danger" | "neutral" | "purple" =>
  status === "completed"
    ? "success"
    : status === "inProgress"
      ? "info"
      : status === "onHold"
        ? "warning"
        : status === "pendingApproval"
          ? "purple"
          : status === "cancelled"
            ? "danger"
            : status === "assigned"
              ? "purple"
              : status === "routed"
                ? "info"
                : "neutral";

const priorityTone = (priority: Priority): "danger" | "warning" | "neutral" =>
  priority === "critical" ? "danger" : priority === "high" ? "warning" : "neutral";

const WO_STATUS_SET = new Set<string>([
  "submitted",
  "routed",
  "assigned",
  "inProgress",
  "onHold",
  "pendingApproval",
  "completed",
  "cancelled",
]);

const statusLabel = (
  t: (key: TranslationKey) => string,
  status: string,
): string =>
  WO_STATUS_SET.has(status)
    ? t(`cmms.woStatus.${status as WorkOrderStatus}`)
    : status;

const formatDateTime = (value: string): string =>
  value ? formatJalali(value, { withTime: true }) : "";

const moneyFormatter = new Intl.NumberFormat("fa-IR");
const hoursFormatter = new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 2 });

const formatMoney = (value: number): string => moneyFormatter.format(Math.round(value));
const formatHours = (value: number): string => hoursFormatter.format(value);

export function WorkOrdersPage(): JSX.Element {
  const { t } = useLocalization();
  const api = useApiClient();
  const codingService = useMemo(
    () =>
      runtimeConfig.demoMode
        ? createDemoEquipmentCodingService(() => demoDevices.map((device) => device.code))
        : createEquipmentCodingService(api),
    [api],
  );
  const service = useMemo(
    () => createMaintenanceService(api, runtimeConfig.demoMode ? suggestRepairScopeLocally : undefined),
    [api],
  );
  const [orders, setOrders] = useState<WorkOrder[]>(runtimeConfig.demoMode ? demoWorkOrders : []);
  const [devices, setDevices] = useState<MaintenanceDevice[]>(
    runtimeConfig.demoMode ? demoDevices : [],
  );
  // Deep-link support: the maintenance dashboard links here with ?status= / ?department=
  // so clicking a chart segment lands on the matching, pre-filtered list.
  const initialFilters = useMemo(() => {
    if (typeof window === "undefined") return { status: "all", department: "all" };
    const params = new URLSearchParams(window.location.search);
    const status = params.get("status");
    const department = params.get("department");
    return {
      status: status && WO_STATUSES.includes(status as WorkOrderStatus) ? status : "all",
      department:
        department && DEPARTMENTS.includes(department as MaintenanceDepartment)
          ? department
          : "all",
    };
  }, []);
  const [view, setView] = useState<"list" | "board">("list");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState(initialFilters.status);
  const [departmentFilter, setDepartmentFilter] = useState(initialFilters.department);
  const [exporting, setExporting] = useState(false);

  /** Download the full filtered list from the server (demos fall back to CSV). */
  const exportOrders = async (format: "csv" | "xlsx" | "pdf"): Promise<void> => {
    setExporting(true);
    try {
      const filters = {
        status: statusFilter === "all" ? "" : statusFilter,
        department: departmentFilter === "all" ? "" : departmentFilter,
        search,
      };
      if (runtimeConfig.demoMode) {
        const header = ["عنوان", "نوع", "وضعیت", "واحد", "درخواست‌دهنده", "تکنسین"];
        const rows = filtered.map((order) => [
          order.title,
          t(`cmms.type.${order.orderType}`),
          t(`cmms.woStatus.${order.status}`),
          taxonomyLabel(t, "cmms.department.", order.department),
          order.requestedByName,
          order.assignedToName,
        ]);
        triggerDownload(rowsToCsvBlob([header, ...rows]), "tekarai-work-orders.csv");
      } else {
        const usedFormat = format;
        const blob = await service.downloadWorkOrdersExport(usedFormat, filters);
        triggerDownload(blob, `tekarai-work-orders.${usedFormat}`);
      }
      setToast(t("cmms.export.ready"));
    } catch {
      setToast(t("cmms.export.failed"));
    } finally {
      setExporting(false);
    }
  };
  const [toast, setToast] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [quickDeviceOpen, setQuickDeviceOpen] = useState(false);
  const [quickPartOpen, setQuickPartOpen] = useState(false);
  const [activeOrder, setActiveOrder] = useState<WorkOrder | null>(null);
  const [detailSection, setDetailSection] = useState<WorkOrderDetailSection>("overview");
  const [assignOrder, setAssignOrder] = useState<WorkOrder | null>(null);
  const [routeOrder, setRouteOrder] = useState<WorkOrder | null>(null);

  const [formDevice, setFormDevice] = useState("");
  const [formTitle, setFormTitle] = useState("");
  const [formDescription, setFormDescription] = useState("");
  const [formType, setFormType] = useState<WorkOrderType>("corrective");
  const [formPriority, setFormPriority] = useState<Priority>("normal");
  const [formDepartment, setFormDepartment] = useState<MaintenanceDepartment | "">("");
  const [formRequestedBy, setFormRequestedBy] = useState("");
  const [technicianName, setTechnicianName] = useState("");
  const [routeDepartment, setRouteDepartment] = useState<MaintenanceDepartment>("general");
  const [approveOrder, setApproveOrder] = useState<WorkOrder | null>(null);
  const [escalateOrder, setEscalateOrder] = useState<WorkOrder | null>(null);
  const [escalateNote, setEscalateNote] = useState("");
  const [rejectOrder, setRejectOrder] = useState<WorkOrder | null>(null);
  const [decisionNote, setDecisionNote] = useState("");
  const [failureCategory, setFailureCategory] = useState("");
  const [failureReason, setFailureReason] = useState("");
  const [reservePartCode, setReservePartCode] = useState("");
  const [reserveQty, setReserveQty] = useState("1");
  const [, setReservationsTick] = useState(0);


  // --- گزارشنامه‌ی خرابی هنگام اتمام خرابی‌ها (موج سوم) ---
  interface CompleteForm {
    reasonCode: string;
    failureSymptom: string;
    rootCause: string;
    actionTaken: string;
    repairScope: RepairScope | "";
    repeatFailure: boolean;
    repairDate: string;
    downtimeMinutes: string;
    labourHours: string;
    labourCost: string;
    partsCost: string;
    resolutionNote: string;
  }
  const emptyCompleteForm: CompleteForm = {
    reasonCode: "", failureSymptom: "", rootCause: "", actionTaken: "", repairScope: "",
    repeatFailure: false, repairDate: "", downtimeMinutes: "",
    labourHours: "", labourCost: "", partsCost: "", resolutionNote: "",
  };
  const [completeOrder, setCompleteOrder] = useState<WorkOrder | null>(null);
  const [reportOrder, setReportOrder] = useState<WorkOrder | null>(null);
  const [completeForm, setCompleteForm] = useState<CompleteForm>(emptyCompleteForm);
  const [repairScopeSuggestion, setRepairScopeSuggestion] = useState<RepairScopeSuggestion | null>(null);
  const [suggestingRepairScope, setSuggestingRepairScope] = useState(false);
  const [repairScopeSuggestionError, setRepairScopeSuggestionError] = useState("");
  const setCompleteField = <K extends keyof CompleteForm>(key: K, value: CompleteForm[K]): void =>
    setCompleteForm((current) => ({ ...current, [key]: value }));

  const openCompleteModal = (order: WorkOrder): void => {
    setCompleteForm({
      ...emptyCompleteForm,
      resolutionNote: order.resolutionNote ?? "",
      repairDate: new Date().toISOString().slice(0, 10),
    });
    setRepairScopeSuggestion(null);
    setRepairScopeSuggestionError("");
    setCompleteOrder(order);
  };

  const requestRepairScopeSuggestion = async (): Promise<void> => {
    if (!completeOrder) return;
    setSuggestingRepairScope(true);
    setRepairScopeSuggestionError("");
    try {
      const evidence = {
        title: completeOrder.title,
        description: completeOrder.description,
        failureSymptom: completeForm.failureSymptom,
        rootCause: completeForm.rootCause,
        actionTaken: completeForm.actionTaken,
      };
      const suggestion = await service.suggestRepairScope(completeOrder.id, evidence);
      setRepairScopeSuggestion(suggestion);
    } catch (error) {
      setRepairScopeSuggestionError(
        error instanceof Error ? error.message : t("cmms.wo.repairScope.suggestionError"),
      );
    } finally {
      setSuggestingRepairScope(false);
    }
  };

  const submitCompletion = async (): Promise<void> => {
    if (!completeOrder) return;
    if (completeOrder.orderType === "corrective" && !completeForm.repairScope) {
      setRepairScopeSuggestionError(t("cmms.wo.repairScope.required"));
      return;
    }
    const [categoryCode = ""] = completeForm.reasonCode.split("-");
    const taggedNote = completeForm.reasonCode
      ? formatFailureNote(categoryCode, completeForm.reasonCode, completeForm.resolutionNote)
      : completeForm.resolutionNote.trim();
    const order = completeOrder;
    setCompleteOrder(null);
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) =>
          item.id === order.id
            ? {
                ...item,
                status: "completed",
                resolutionNote: taggedNote,
                ...(order.orderType === "corrective" && completeForm.repairScope
                  ? { repairScope: completeForm.repairScope }
                  : {}),
              }
            : item,
        ),
      );
      setToast(t("cmms.wo.statusSuccess"));
      return;
    }
    try {
      await service.recordWorkOrderClosure(order.id, {
        failureSymptom: completeForm.failureSymptom.trim(),
        rootCause: completeForm.rootCause.trim(),
        actionTaken: completeForm.actionTaken.trim(),
        ...(order.orderType === "corrective" && completeForm.repairScope
          ? { repairScope: completeForm.repairScope }
          : {}),
        repeatFailure: completeForm.repeatFailure,
        repairFinishedAt: completeForm.repairDate || "",
        downtimeMinutes: Number(completeForm.downtimeMinutes) || 0,
        labourHours: completeForm.labourHours || "0",
        labourCost: completeForm.labourCost || "0",
        partsCost: completeForm.partsCost || "0",
      });
      await service.changeWorkOrderStatus(order.id, "completed", taggedNote);
      setToast(t("cmms.wo.statusSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  // هم‌گام‌سازی تیمی: رزروهای سرور را در باز شدن صفحه بکشیم
  useEffect(() => {
    void syncReservationsFromServer().then((ok) => {
      if (ok) setReservationsTick((tick) => tick + 1);
    });
  }, []);
  const [history, setHistory] = useState<WorkOrderHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [parts, setParts] = useState<SparePart[]>([]);
  const [partUsage, setPartUsage] = useState<WorkOrderPartUsage[]>([]);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  // اسکن و برچسب: تکنسین برگه‌ی سفارش کار را اسکن می‌کند تا همین‌جا باز شود.
  const [scanOpen, setScanOpen] = useState(false);
  const [qrOrder, setQrOrder] = useState<WorkOrder | null>(null);
  // کار بدون اینترنت: آخرین فهرست خوانده‌شده و زمان آن.
  const offline = useOptionalOffline();
  const [staleSince, setStaleSince] = useState("");
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(!runtimeConfig.demoMode);
  const [searchParams, setSearchParams] = useSearchParams();
  const [partCode, setPartCode] = useState("");
  const [partName, setPartName] = useState("");
  const [partUnit, setPartUnit] = useState("عدد");
  const [partStock, setPartStock] = useState("0");
  const [partMinimum, setPartMinimum] = useState("0");
  const [consumePartId, setConsumePartId] = useState("");
  const [consumeQuantity, setConsumeQuantity] = useState("1");
  const [consumeNote, setConsumeNote] = useState("");
  const [partUnitCost, setPartUnitCost] = useState("0");
  // Time & cost tracking (ثبت زمان و هزینه).
  const [costSummary, setCostSummary] = useState<WorkOrderCostSummary | null>(null);
  const [demoLabour, setDemoLabour] = useState<LabourEntry[]>([]);
  const [labourTechnician, setLabourTechnician] = useState("");
  const [labourHours, setLabourHours] = useState("1");
  const [labourRate, setLabourRate] = useState("0");
  const [labourNote, setLabourNote] = useState("");

  const deviceNames = useMemo(
    () => new Map(devices.map((device) => [device.id, `${device.code} — ${device.name}`])),
    [devices],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (runtimeConfig.demoMode) return;
    setListLoading(true);
    try {
      const [woList, deviceList, partList] = await Promise.all([
        service.listWorkOrders(),
        service.listDevices().catch(() => [] as MaintenanceDevice[]),
        service.listSpareParts().catch(() => [] as SparePart[]),
      ]);
      setListError("");
      setOrders(woList);
      setDevices(deviceList);
      setParts(partList);
      setStaleSince("");
      // Keep a copy for the basement: these three lists are everything a
      // technician needs to keep working without a signal.
      await offline?.queue.cacheRead("maintenance:workOrders", woList);
      await offline?.queue.cacheRead("maintenance:devices", deviceList);
      await offline?.queue.cacheRead("maintenance:spareParts", partList);
    } catch (error) {
      setListError(error instanceof Error ? `دریافت فهرست درخواست‌ها ناموفق بود: ${error.message}` : "دریافت فهرست درخواست‌ها ناموفق بود؛ اتصال و دسترسی را بررسی کنید.");
      if (!offline || !isConnectivityFailure(error)) return;
      const [cachedOrders, cachedDevices, cachedParts] = await Promise.all([
        offline.queue.readCached<WorkOrder[]>("maintenance:workOrders"),
        offline.queue.readCached<MaintenanceDevice[]>("maintenance:devices"),
        offline.queue.readCached<SparePart[]>("maintenance:spareParts"),
      ]);
      if (!cachedOrders) return;
      setOrders(cachedOrders.payload);
      if (cachedDevices) setDevices(cachedDevices.payload);
      if (cachedParts) setParts(cachedParts.payload);
      // Never let a cached list look live — people act on what they read.
      setStaleSince(cachedOrders.cachedAt);
    } finally {
      setListLoading(false);
    }
  }, [offline, service]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (activeOrder) setDetailSection("overview");
  }, [activeOrder?.id]);

  const jumpToDetailSection = useCallback((section: WorkOrderDetailSection): void => {
    setDetailSection(section);
    if (!activeOrder) return;
    const target = document.getElementById(`work-order-${activeOrder.id}-${section}`);
    target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [activeOrder?.id]);

  useEffect(() => {
    if (!activeOrder) {
      setHistory([]);
      return;
    }
    if (runtimeConfig.demoMode) {
      setHistory([]);
      return;
    }
    const controller = new AbortController();
    setHistoryLoading(true);
    service
      .listWorkOrderHistory(activeOrder.id, controller.signal)
      .then((entries) => setHistory(entries))
      .catch(() => setHistory([]))
      .finally(() => setHistoryLoading(false));
    return () => controller.abort();
  }, [activeOrder, service]);

  useEffect(() => {
    if (!activeOrder || runtimeConfig.demoMode) {
      setPartUsage([]);
      return;
    }
    const controller = new AbortController();
    service
      .listWorkOrderParts(activeOrder.id, controller.signal)
      .then(setPartUsage)
      .catch(() => setPartUsage([]));
    return () => controller.abort();
  }, [activeOrder, service]);

  // Cost summary (labour hours/cost + parts cost + total) for the open order.
  useEffect(() => {
    if (!activeOrder || runtimeConfig.demoMode) {
      setCostSummary(null);
      return;
    }
    const controller = new AbortController();
    service
      .getWorkOrderCostSummary(activeOrder.id, controller.signal)
      .then(setCostSummary)
      .catch(() => setCostSummary(null));
    return () => controller.abort();
  }, [activeOrder, service]);

  // Suggest the assigned technician as the default name in the labour form.
  useEffect(() => {
    setLabourTechnician(activeOrder?.assignedToName ?? "");
  }, [activeOrder?.id, activeOrder?.assignedToName]);

  // ?focus=<id> — where a scanned work-order label lands, whether it was
  // opened from inside the app or by the phone's camera app.
  const focusId = searchParams.get("focus") ?? "";
  useEffect(() => {
    if (!focusId) return;
    const found = orders.find((order) => order.id === focusId);
    if (!found) return;
    setActiveOrder(found);
    const next = new URLSearchParams(searchParams);
    next.delete("focus");
    setSearchParams(next, { replace: true });
  }, [focusId, orders, searchParams, setSearchParams]);

  const filtered = useMemo(
    () =>
      orders.filter(
        (order) =>
          (statusFilter === "all" || order.status === statusFilter) &&
          (departmentFilter === "all" || order.department === departmentFilter) &&
          `${order.title} ${order.requestedByName} ${order.assignedToName}`
            .toLowerCase()
            .includes(search.toLowerCase()),
      ),
    [orders, search, statusFilter, departmentFilter],
  );

  const openCreate = (): void => {
    setFormDevice(devices[0]?.id ?? "");
    setFormTitle("");
    setFormDescription("");
    setFormType("corrective");
    setFormPriority("normal");
    setFormDepartment("");
    setFormRequestedBy("");
    setCreateOpen(true);
  };

  const submitOrder = async (): Promise<void> => {
    if (!formDevice || !formTitle.trim()) return;
    // A work order inherits the device's department unless one is chosen.
    const selectedDevice = devices.find((device) => device.id === formDevice);
    const resolvedDepartment: MaintenanceDepartment =
      formDepartment || selectedDevice?.department || "general";
    if (runtimeConfig.demoMode) {
      const order: WorkOrder = {
        id: `wo-${Date.now()}`,
        deviceId: formDevice,
        title: formTitle.trim(),
        description: formDescription.trim(),
        orderType: formType,
        priority: formPriority,
        status: "submitted",
        department: resolvedDepartment,
        requestedByName: formRequestedBy.trim(),
        assignedToName: "",
        resolutionNote: "",
        createdAt: "2026-09-22",
        closedAt: "",
      };
      setOrders((current) => [order, ...current]);
      setCreateOpen(false);
      setToast(t("cmms.wo.createSuccess"));
      return;
    }
    try {
      await service.submitWorkOrder({
        deviceId: formDevice,
        title: formTitle.trim(),
        description: formDescription.trim(),
        orderType: formType,
        priority: formPriority,
        department: formDepartment,
        requestedByName: formRequestedBy.trim(),
      });
      setCreateOpen(false);
      setToast(t("cmms.wo.createSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const assign = async (): Promise<void> => {
    if (!assignOrder || !technicianName.trim()) return;
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) =>
          item.id === assignOrder.id
            ? { ...item, status: "assigned", assignedToName: technicianName.trim() }
            : item,
        ),
      );
      setAssignOrder(null);
      setTechnicianName("");
      setToast(t("cmms.wo.assignSuccess"));
      return;
    }
    try {
      await service.assignWorkOrder(assignOrder.id, technicianName.trim());
      setAssignOrder(null);
      setTechnicianName("");
      setToast(t("cmms.wo.assignSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const route = async (): Promise<void> => {
    if (!routeOrder) return;
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) =>
          item.id === routeOrder.id
            ? { ...item, status: "routed", department: routeDepartment, assignedToName: "" }
            : item,
        ),
      );
      setRouteOrder(null);
      setToast(t("cmms.wo.routeSuccess"));
      return;
    }
    try {
      await service.routeWorkOrder(routeOrder.id, routeDepartment);
      setRouteOrder(null);
      setToast(t("cmms.wo.routeSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const generatePm = async (): Promise<void> => {
    if (runtimeConfig.demoMode) {
      setToast(t("cmms.wo.generatePmDemo"));
      return;
    }
    try {
      const created = await service.generatePmWorkOrders();
      setToast(
        created.length > 0
          ? t("cmms.wo.generatePmSuccess").replace("{count}", String(created.length))
          : t("cmms.wo.generatePmNone"),
      );
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const changeStatus = async (order: WorkOrder, target: WorkOrderStatus): Promise<void> => {
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) => (item.id === order.id ? { ...item, status: target } : item)),
      );
      setToast(t("cmms.wo.statusSuccess"));
      return;
    }
    try {
      await service.changeWorkOrderStatus(order.id, target);
      setToast(t("cmms.wo.statusSuccess"));
      await refresh();
    } catch (error) {
      // A refusal (wrong transition, no permission) is shown as-is; only a
      // connectivity failure is queued, with the status applied locally so
      // the board matches what the technician just did.
      if (offline && isConnectivityFailure(error)) {
        await offline.enqueue({
          kind: "workOrder.status",
          // baselineStatus is what the technician was looking at. If the
          // order has moved on by the time this syncs, the server reports a
          // conflict instead of silently overwriting the newer value.
          payload: { workOrderId: order.id, target, baselineStatus: order.status },
          label: `${order.title} → ${t(`cmms.woStatus.${target}`)}`,
        });
        setOrders((current) =>
          current.map((item) => (item.id === order.id ? { ...item, status: target } : item)),
        );
        setToast(t("offline.queuedGeneric"));
        return;
      }
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const autoAssign = async (order: WorkOrder): Promise<void> => {
    if (runtimeConfig.demoMode) {
      setToast(t("cmms.wo.autoAssignDemo"));
      return;
    }
    try {
      await service.autoAssignWorkOrder(order.id);
      setToast(t("cmms.wo.autoAssignSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const approve = async (): Promise<void> => {
    if (!approveOrder) return;
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) =>
          item.id === approveOrder.id ? { ...item, status: "completed" } : item,
        ),
      );
      setApproveOrder(null);
      setDecisionNote("");
      setToast(t("cmms.wo.approveSuccess"));
      return;
    }
    try {
      await service.approveWorkOrder(
        approveOrder.id,
        formatFailureNote(failureCategory, failureReason, decisionNote),
      );
      setApproveOrder(null);
      setDecisionNote("");
      setToast(t("cmms.wo.approveSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const reject = async (): Promise<void> => {
    if (!rejectOrder) return;
    if (runtimeConfig.demoMode) {
      setOrders((current) =>
        current.map((item) =>
          item.id === rejectOrder.id ? { ...item, status: "inProgress" } : item,
        ),
      );
      setRejectOrder(null);
      setDecisionNote("");
      setToast(t("cmms.wo.rejectSuccess"));
      return;
    }
    try {
      await service.rejectWorkOrder(rejectOrder.id, decisionNote.trim());
      setRejectOrder(null);
      setDecisionNote("");
      setToast(t("cmms.wo.rejectSuccess"));
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const escalate = async (): Promise<void> => {
    if (!escalateOrder) return;
    if (runtimeConfig.demoMode) {
      // دمو چارت سازمانی ندارد؛ رفتار شبیه‌سازی می‌شود و صریحاً برچسب می‌خورد.
      setOrders((current) =>
        current.map((item) =>
          item.id === escalateOrder.id
            ? { ...item, status: "assigned", assignedToName: "رده بالاتر (دمو)" }
            : item,
        ),
      );
      setEscalateOrder(null);
      setEscalateNote("");
      setToast(t("cmms.wo.escalateDone", { name: "رده بالاتر (دمو)" }));
      return;
    }
    try {
      const updated = await service.escalateWorkOrder(escalateOrder.id, escalateNote.trim());
      setOrders((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      setEscalateOrder(null);
      setEscalateNote("");
      setToast(t("cmms.wo.escalateDone", { name: updated.assignedToName }));
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const createPart = async (): Promise<void> => {
    if (!partCode.trim() || !partName.trim()) return;
    if (runtimeConfig.demoMode) {
      setParts((current) => [
        ...current,
        {
          id: `part-${Date.now()}`,
          code: partCode.trim().toUpperCase(),
          name: partName.trim(),
          unit: partUnit.trim() || "عدد",
          quantityOnHand: Number(partStock),
          minimumStock: Number(partMinimum),
          unitCost: Number(partUnitCost),
          lowStock: Number(partStock) <= Number(partMinimum),
          createdAt: new Date().toISOString(),
          updatedAt: "",
        },
      ]);
      setPartCode("");
      setPartName("");
      setToast("قطعه با موفقیت در انبار ثبت شد.");
      return;
    }
    try {
      await service.createSparePart({
        code: partCode.trim(),
        name: partName.trim(),
        unit: partUnit.trim() || "عدد",
        quantityOnHand: Number(partStock),
        minimumStock: Number(partMinimum),
        unitCost: Number(partUnitCost),
      });
      setPartCode("");
      setPartName("");
      setPartStock("0");
      setPartMinimum("0");
      setPartUnitCost("0");
      setToast("قطعه با موفقیت در انبار ثبت شد.");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "ثبت قطعه انجام نشد.");
    }
  };

  /** «➕ افزودن دستگاه جدید…» from the order form's device picker. */
  const saveQuickDevice = async (input: QuickDeviceInput): Promise<string> => {
    if (runtimeConfig.demoMode) {
      const device: MaintenanceDevice = {
        id: `dev-${Date.now()}`,
        code: input.code.toUpperCase(),
        name: input.name,
        location: input.location ?? "",
        status: "operational",
        department: (input.department as MaintenanceDepartment) || "general",
        pmIntervalDays: input.pmIntervalDays ?? 0,
        lastPmDate: "",
        nextDueDate: "",
        pmDue: false,
        createdAt: new Date().toISOString(),
      };
      setDevices((current) => [device, ...current]);
      setToast("دستگاه ثبت شد و در فرم انتخاب گردید.");
      return device.id;
    }
    const created = await service.registerDevice({
      code: input.code,
      name: input.name,
      location: input.location,
      department: input.department || undefined,
      pmIntervalDays: input.pmIntervalDays,
    });
    setToast("دستگاه ثبت شد و در فرم انتخاب گردید.");
    await refresh();
    return created.id;
  };

  /** «➕ افزودن قطعه‌ی جدید…» from the consume-from-stock picker. */
  const saveQuickPart = async (input: QuickPartInput): Promise<string> => {
    if (runtimeConfig.demoMode) {
      const part: SparePart = {
        id: `part-${Date.now()}`,
        code: input.code.toUpperCase(),
        name: input.name,
        unit: input.unit,
        quantityOnHand: input.quantityOnHand,
        minimumStock: input.minimumStock,
        unitCost: input.unitCost,
        lifecycleImpact: input.lifecycleImpact,
        lowStock: input.quantityOnHand <= input.minimumStock,
        createdAt: new Date().toISOString(),
        updatedAt: "",
      };
      setParts((current) => [...current, part]);
      setToast("قطعه ثبت شد و برای مصرف انتخاب گردید.");
      return part.id;
    }
    const created = await service.createSparePart(input);
    setToast("قطعه ثبت شد و برای مصرف انتخاب گردید.");
    await refresh();
    return created.id;
  };

  const consumePart = async (): Promise<void> => {
    if (!activeOrder || !consumePartId || Number(consumeQuantity) <= 0) return;
    const selectedPart = parts.find((part) => part.id === consumePartId);
    const requestedQuantity = Number(consumeQuantity);
    if (!selectedPart || selectedPart.quantityOnHand < requestedQuantity) {
      setToast("موجودی قطعه کافی نیست.");
      return;
    }
    if (runtimeConfig.demoMode) {
      setParts((current) => current.map((part) =>
        part.id === selectedPart.id
          ? {
              ...part,
              quantityOnHand: part.quantityOnHand - requestedQuantity,
              lowStock: part.quantityOnHand - requestedQuantity <= part.minimumStock,
            }
          : part,
      ));
      setPartUsage((current) => [{
        id: `usage-${Date.now()}`,
        workOrderId: activeOrder.id,
        partId: selectedPart.id,
        partCode: selectedPart.code,
        partName: selectedPart.name,
        unit: selectedPart.unit,
        quantity: requestedQuantity,
        unitCost: selectedPart.unitCost,
        totalCost: requestedQuantity * selectedPart.unitCost,
        note: consumeNote.trim(),
        consumedAt: new Date().toISOString(),
      }, ...current]);
      setConsumeQuantity("1");
      setConsumeNote("");
      setToast("قطعه مصرفی ثبت و از موجودی انبار کسر شد.");
      return;
    }
    try {
      await service.consumeSparePart(
        activeOrder.id,
        consumePartId,
        Number(consumeQuantity),
        consumeNote.trim(),
      );
      const [usage, inventory, summary] = await Promise.all([
        service.listWorkOrderParts(activeOrder.id),
        service.listSpareParts(),
        service.getWorkOrderCostSummary(activeOrder.id).catch(() => costSummary),
      ]);
      setPartUsage(usage);
      setParts(inventory);
      setCostSummary(summary);
      setConsumeQuantity("1");
      setConsumeNote("");
      setToast("قطعه مصرفی ثبت و از موجودی انبار کسر شد.");
    } catch (error) {
      setToast(error instanceof Error ? error.message : "موجودی قطعه کافی نیست.");
    }
  };

  /** Re-pull the labour/cost totals after the server changed them. */
  const refreshCostSummary = useCallback(async (): Promise<void> => {
    if (!activeOrder || runtimeConfig.demoMode) return;
    try {
      setCostSummary(await service.getWorkOrderCostSummary(activeOrder.id));
    } catch {
      /* keep the previous totals rather than blanking the panel */
    }
  }, [activeOrder, service]);

  // -- Time & cost tracking (ثبت زمان و هزینه) ---------------------------------
  const logLabour = async (): Promise<void> => {
    if (!activeOrder || !labourTechnician.trim() || Number(labourHours) <= 0) return;
    const hours = Number(labourHours);
    const rate = Number(labourRate) || 0;
    if (runtimeConfig.demoMode) {
      setDemoLabour((current) => [
        {
          id: `labour-${Date.now()}`,
          workOrderId: activeOrder.id,
          technicianName: labourTechnician.trim(),
          hours,
          hourlyRate: rate,
          totalCost: hours * rate,
          workedAt: new Date().toISOString(),
          note: labourNote.trim(),
          createdAt: new Date().toISOString(),
        },
        ...current,
      ]);
      setLabourHours("1");
      setLabourNote("");
      setToast(t("cmms.cost.logged"));
      return;
    }
    try {
      await service.logLabourEntry(activeOrder.id, {
        technicianName: labourTechnician.trim(),
        hours,
        hourlyRate: rate,
        note: labourNote.trim(),
      });
      const summary = await service.getWorkOrderCostSummary(activeOrder.id);
      setCostSummary(summary);
      setLabourHours("1");
      setLabourNote("");
      setToast(t("cmms.cost.logged"));
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const deleteLabour = async (entryId: string): Promise<void> => {
    if (!activeOrder) return;
    if (runtimeConfig.demoMode) {
      setDemoLabour((current) => current.filter((entry) => entry.id !== entryId));
      setToast(t("cmms.cost.entryDeleted"));
      return;
    }
    try {
      await service.deleteLabourEntry(entryId);
      const summary = await service.getWorkOrderCostSummary(activeOrder.id);
      setCostSummary(summary);
      setToast(t("cmms.cost.entryDeleted"));
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("cmms.wo.saveFailed"));
    }
  };

  const openCount = orders.filter(
    (order) => order.status !== "completed" && order.status !== "cancelled",
  ).length;
  const inProgressCount = orders.filter((order) => order.status === "inProgress").length;

  // Cost evidence shown in the detail modal: local rows in demo mode,
  // the server-computed summary otherwise (ثبت زمان و هزینه).
  const labourEntries: LabourEntry[] = runtimeConfig.demoMode
    ? demoLabour
    : (costSummary?.labourEntries ?? []);
  const labourHoursTotal = runtimeConfig.demoMode
    ? demoLabour.reduce((total, entry) => total + entry.hours, 0)
    : (costSummary?.labourHours ?? 0);
  const labourCostTotal = runtimeConfig.demoMode
    ? demoLabour.reduce((total, entry) => total + entry.totalCost, 0)
    : (costSummary?.labourCost ?? 0);
  const partsCostTotal = runtimeConfig.demoMode
    ? partUsage.reduce((total, usage) => total + usage.totalCost, 0)
    : (costSummary?.partsCost ?? 0);

  /** برچسب «کد/علت خرابی» از روی یادداشت موج ۱ — پیشوند ساخت‌یافته. */
  const breakdownSymptom = (note: string): string => {
    const match = /کد\/علت خرابی: \[([^\]]+)\]/.exec(note ?? "");
    return match ? match[1] : "";
  };

  const columns: DataTableColumn<WorkOrder>[] = [
    {
      key: "title",
      label: t("cmms.wo.woTitle"),
      accessor: (row) => row.title,
      sortable: true,
      width: "26%",
      render: (row) => (
        <button type="button" className="link-cell" onClick={() => setActiveOrder(row)}>
          <span className={`task-priority-dot task-priority-dot--${row.priority}`} />
          {row.title}
        </button>
      ),
    },
    {
      key: "device",
      label: t("cmms.wo.device"),
      accessor: (row) => deviceNames.get(row.deviceId) ?? row.deviceId,
      render: (row) => (
        <span className="muted-cell">{deviceNames.get(row.deviceId) ?? row.deviceId}</span>
      ),
    },
    {
      key: "orderType",
      label: t("cmms.wo.type"),
      accessor: (row) => row.orderType,
      sortable: true,
      render: (row) => <Badge tone="info" className="work-order-type-badge"><ContextSticker kind={row.orderType} size="xs" />{t(`cmms.type.${row.orderType}`)}</Badge>,
    },
    {
      key: "department",
      label: t("cmms.wo.department"),
      accessor: (row) => row.department,
      sortable: true,
      render: (row) => <Badge tone="neutral">{taxonomyLabel(t, "cmms.department.", row.department)}</Badge>,
    },
    {
      key: "status",
      label: t("cmms.wo.status"),
      accessor: (row) => row.status,
      sortable: true,
      render: (row) => (
        <Badge tone={statusTone(row.status)} dot>
          {t(`cmms.woStatus.${row.status}`)}
        </Badge>
      ),
    },
    {
      key: "priority",
      label: t("cmms.wo.priority"),
      accessor: (row) => row.priority,
      sortable: true,
      render: (row) => <Badge tone={priorityTone(row.priority)}>{t(`cmms.priority.${row.priority}`)}</Badge>,
    },
    {
      key: "assignedToName",
      label: t("cmms.wo.assignedTo"),
      accessor: (row) => row.assignedToName,
      render: (row) =>
        row.assignedToName ? (
          <div className="person-cell">
            <Avatar name={row.assignedToName} size="sm" tone="purple" />
            <span>{row.assignedToName}</span>
          </div>
        ) : (
          <span className="muted-cell">{t("cmms.common.none")}</span>
        ),
    },
  ];

  return (
    <div className="page cmms-work-orders-page">
      <SectionHeader
        eyebrow={t("nav.maintenance")}
        title={t("cmms.wo.title")}
        subtitle={t("cmms.wo.subtitle")}
        actions={
          <div className="cmms-header-actions">
            <Button variant="secondary" icon="search" onClick={() => setScanOpen(true)}>
              {t("scan.button")}
            </Button>
          <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderCreate}>
            <div className="cmms-header-actions">
              <Button variant="secondary" icon="layers" onClick={() => setInventoryOpen(true)}>
                انبار قطعات
              </Button>
              <Button variant="secondary" icon="refresh" onClick={generatePm}>
                {t("cmms.wo.generatePm")}
              </Button>
              <Button variant="primary" icon="plus" onClick={openCreate}>
                {t("cmms.wo.new")}
              </Button>
            </div>
          </PermissionGuard>
          </div>
        }
      />

      {staleSince && (
        <p className="offline-stale-note">
          <Icon name="cloud" size={15} />
          {t("offline.staleData", { at: formatDateTime(staleSince) })}
        </p>
      )}

      <div className="metric-grid">
        <MetricCard detail={metricDetail(orders.filter(order => order.status !== "completed" && order.status !== "cancelled"), [["title", "عنوان درخواست"], ["status", "وضعیت"], ["priority", "اولویت"], ["assignedToName", "مسئول"], ["createdAt", "تاریخ ثبت"]], undefined, row => `/app/maintenance/work-orders?focus=${encodeURIComponent(row.id)}`)}  label={t("cmms.metric.openWo")} value={openCount} icon="checkSquare" tone="amber" />
        <MetricCard detail={metricDetail(orders.filter(order => order.status === "inProgress"), [["title", "عنوان درخواست"], ["status", "وضعیت"], ["priority", "اولویت"], ["assignedToName", "مسئول"], ["createdAt", "تاریخ ثبت"]], undefined, row => `/app/maintenance/work-orders?focus=${encodeURIComponent(row.id)}`)}  label={t("cmms.woStatus.inProgress")} value={inProgressCount} icon="activity" tone="blue" />
        <MetricCard detail={metricDetail(devices, [["name", "نام تجهیز"], ["code", "کد"], ["status", "وضعیت"], ["nextDueDate", "موعد سرویس"]], undefined, row => `/app/maintenance/devices/${encodeURIComponent(row.id)}/profile`)}  label={t("cmms.metric.totalDevices")} value={devices.length} icon="cpu" tone="purple" />
      </div>

      <Card className="content-card" padding="none">
        <div className="view-toolbar">
          <div className="segmented-control" role="tablist" aria-label={t("cmms.wo.title")}>
            {(["list", "board"] as const).map((item) => (
              <button
                key={item}
                role="tab"
                aria-selected={view === item}
                className={view === item ? "is-active" : ""}
                onClick={() => setView(item)}
              >
                {item === "list" ? t("cmms.wo.list") : t("cmms.wo.board")}
              </button>
            ))}
          </div>
          <div className="list-toolbar">
            <div className="search-box">
              <Icon name="search" size={16} />
              <input
                value={search}
                aria-label={t("cmms.wo.search")}
                placeholder={t("cmms.wo.search")}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <SelectInput
              aria-label={t("cmms.wo.status")}
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
              options={[
                { value: "all", label: t("cmms.common.all") },
                ...WO_STATUSES.map((status) => ({
                  value: status,
                  label: t(`cmms.woStatus.${status}`),
                })),
              ]}
            />
            <SelectInput
              aria-label={t("cmms.wo.department")}
              value={departmentFilter}
              onChange={(event) => setDepartmentFilter(event.target.value)}
              options={[
                { value: "all", label: t("cmms.department.allUnits") },
                ...mergeOptions({
                  canonical: DEPARTMENTS,
                  translate: (department) => taxonomyLabel(t, "cmms.department.", department),
                  fromData: orders.map((item) => item.department),
                  catalogKey: "device.department",
                }),
              ]}
            />
            <Button
              variant="ghost"
              size="sm"
              icon="table"
              disabled={exporting}
              onClick={() => void exportOrders("xlsx")}
            >
              {t("cmms.export.excel")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="download"
              disabled={exporting}
              onClick={() => void exportOrders("pdf")}
            >
              {t("cmms.export.pdf")}
            </Button>
          </div>
        </div>
        {listError && <div className="card-pad" role="alert"><p>{listError}</p><p>این خطا به معنی ثبت‌نشدن درخواست‌های قبلی نیست؛ درخواست را دوباره ثبت نکنید.</p><Button disabled={listLoading} onClick={() => { void refresh(); }}>تلاش دوباره</Button></div>}
        {listError && orders.length === 0 ? null : view === "list" ? (
          <DataTable
            columns={columns}
            data={filtered}
            rowKey={(row) => row.id}
            search=""
            empty={{ title: listLoading ? "در حال دریافت درخواست‌ها…" : t("cmms.wo.empty"), sticker: <ContextSticker kind="workOrder" size="md" /> }}
            exportName="tekarai-work-orders"
          />
        ) : (
          <WorkOrderBoard orders={filtered} onOpen={setActiveOrder} deviceNames={deviceNames} />
        )}
      </Card>

      <Modal
        open={createOpen}
        title={t("cmms.wo.createTitle")}
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="primary" icon="check" onClick={submitOrder}>
              {t("cmms.wo.save")}
            </Button>
          </>
        }
      >
        <QuickAddSelect
          label={t("cmms.wo.device")}
          value={formDevice}
          onChange={setFormDevice}
          addLabel="➕ افزودن دستگاه جدید…"
          onQuickAdd={() => setQuickDeviceOpen(true)}
          options={devices.map((device) => ({
            value: device.id,
            label: `${device.code} — ${device.name}`,
          }))}
        />
        <TextInput
          label={t("cmms.wo.woTitle")}
          required
          value={formTitle}
          onChange={(event) => setFormTitle(event.target.value)}
          autoFocus
        />
        <TextArea
          label={t("cmms.wo.description")}
          value={formDescription}
          onChange={(event) => setFormDescription(event.target.value)}
        />
        <div className="form-grid form-grid--compact">
          <SelectInput
            label={t("cmms.wo.type")}
            value={formType}
            onChange={(event) => setFormType(event.target.value as WorkOrderType)}
            options={WO_TYPES.map((type) => ({ value: type, label: t(`cmms.type.${type}`) }))}
          />
          <SelectInput
            label={t("cmms.wo.priority")}
            value={formPriority}
            onChange={(event) => setFormPriority(event.target.value as Priority)}
            options={PRIORITIES.map((priority) => ({
              value: priority,
              label: t(`cmms.priority.${priority}`),
            }))}
          />
        </div>
        <CreatableSelect
          label={t("cmms.wo.department")}
          value={formDepartment}
          onChange={(value) => setFormDepartment(value as MaintenanceDepartment | "")}
          catalogKey="device.department"
          canonical={DEPARTMENTS}
          options={[
            { value: "", label: t("cmms.wo.departmentInherit") },
            ...mergeOptions({
              canonical: DEPARTMENTS,
              translate: (department) => taxonomyLabel(t, "cmms.department.", department),
              fromData: orders.map((item) => item.department),
              catalogKey: "device.department",
              current: formDepartment,
            }),
          ]}
        />
        <TextInput
          label={t("cmms.wo.requestedBy")}
          value={formRequestedBy}
          onChange={(event) => setFormRequestedBy(event.target.value)}
        />
      </Modal>

      <Modal
        open={Boolean(assignOrder)}
        title={t("cmms.wo.assignTitle")}
        onClose={() => setAssignOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAssignOrder(null)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="primary" icon="check" onClick={assign}>
              {t("cmms.wo.assign")}
            </Button>
          </>
        }
      >
        <TextInput
          label={t("cmms.wo.technicianName")}
          required
          value={technicianName}
          onChange={(event) => setTechnicianName(event.target.value)}
          autoFocus
        />
      </Modal>

      <Modal
        open={Boolean(routeOrder)}
        title={t("cmms.wo.routeTitle")}
        onClose={() => setRouteOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRouteOrder(null)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="primary" icon="check" onClick={route}>
              {t("cmms.wo.route")}
            </Button>
          </>
        }
      >
        <p className="detail-panel__description">{t("cmms.wo.routeHelp")}</p>
        <CreatableSelect
          label={t("cmms.wo.department")}
          value={routeDepartment}
          onChange={(value) => setRouteDepartment(value as MaintenanceDepartment)}
          catalogKey="device.department"
          canonical={DEPARTMENTS}
          options={mergeOptions({
            canonical: DEPARTMENTS,
            translate: (department) => taxonomyLabel(t, "cmms.department.", department),
            fromData: orders.map((item) => item.department),
            catalogKey: "device.department",
            current: routeDepartment,
          })}
        />
      </Modal>

      <Modal
        open={inventoryOpen}
        title="انبار قطعات یدکی"
        onClose={() => setInventoryOpen(false)}
        footer={
          <Button variant="secondary" onClick={() => setInventoryOpen(false)}>
            {t("cmms.common.close")}
          </Button>
        }
      >
        <PermissionGuard permission={PERMISSIONS.maintenanceInventoryManage}>
          <div className="form-grid form-grid--compact">
            <TextInput label="کد قطعه" required value={partCode} onChange={(event) => setPartCode(event.target.value)} />
            <TextInput label="نام قطعه" required value={partName} onChange={(event) => setPartName(event.target.value)} />
            <CreatableSelect
              label="واحد"
              value={partUnit}
              onChange={setPartUnit}
              catalogKey="part.unit"
              canonical={PART_UNITS}
              options={mergeOptions({
                canonical: PART_UNITS,
                translate: (item) => item,
                catalogKey: "part.unit",
                current: partUnit,
              })}
            />
            <TextInput label="موجودی اولیه" type="number" min="0" step="0.001" value={partStock} onChange={(event) => setPartStock(event.target.value)} />
            <TextInput label="حداقل موجودی" type="number" min="0" step="0.001" value={partMinimum} onChange={(event) => setPartMinimum(event.target.value)} />
            <TextInput label={t("cmms.cost.unitPrice")} type="number" min="0" step="1000" value={partUnitCost} onChange={(event) => setPartUnitCost(event.target.value)} />
            <Button variant="primary" icon="plus" onClick={createPart}>ثبت قطعه</Button>
          </div>
        </PermissionGuard>
        <div className="cmms-timeline">
          <h4 className="cmms-timeline__title">موجودی فعلی</h4>
          {parts.length === 0 ? (
            <p className="detail-panel__description">هنوز قطعه‌ای در انبار ثبت نشده است.</p>
          ) : (
            <div className="detail-stats">
              {parts.map((part) => (
                <div key={part.id}>
                  <span>{part.code} — {part.name}</span>
                  <strong>
                    {part.quantityOnHand} {part.unit}{" "}
                    {part.lowStock && <Badge tone="danger">کمبود موجودی</Badge>}
                  </strong>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(activeOrder)}
        title={activeOrder?.title ?? t("cmms.wo.detailTitle")}
        wide
        className="work-order-detail-modal"
        onClose={() => setActiveOrder(null)}
        footer={
          <Button variant="secondary" onClick={() => setActiveOrder(null)}>
            {t("cmms.common.close")}
          </Button>
        }
      >
        {activeOrder && (
          <div className="detail-panel work-order-detail">
            <div
              className="work-order-detail__identity"
              id={`work-order-${activeOrder.id}-overview`}
            >
              <span className="work-order-detail__identity-icon"><Icon name="cpu" size={18} /></span>
              <div className="work-order-detail__identity-copy">
                <span>{t("cmms.wo.device")}</span>
                <strong>{deviceNames.get(activeOrder.deviceId) ?? activeOrder.deviceId}</strong>
              </div>
              <span className="work-order-detail__created">
                <Icon name="calendar" size={14} />
                {t("cmms.wo.createdAt")}: {formatJalali(activeOrder.createdAt, { withTime: true })}
              </span>
            </div>
            <div className="detail-stats">
              <div>
                <span>{t("cmms.wo.type")}</span>
                <strong>{t(`cmms.type.${activeOrder.orderType}`)}</strong>
              </div>
              <div>
                <span>{t("cmms.wo.status")}</span>
                <strong>{t(`cmms.woStatus.${activeOrder.status}`)}</strong>
              </div>
              <div>
                <span>{t("cmms.wo.department")}</span>
                <strong>{taxonomyLabel(t, "cmms.department.", activeOrder.department)}</strong>
              </div>
              <div>
                <span>{t("cmms.wo.priority")}</span>
                <strong>{t(`cmms.priority.${activeOrder.priority}`)}</strong>
              </div>
              <div>
                <span>{t("cmms.wo.requestedBy")}</span>
                <strong>{activeOrder.requestedByName || t("cmms.common.none")}</strong>
              </div>
              <div>
                <span>{t("cmms.wo.assignedTo")}</span>
                <strong>{activeOrder.assignedToName || t("cmms.common.none")}</strong>
              </div>
              {activeOrder.slaDueAt && (
                <div>
                  <span>{t("cmms.wo.slaDue")}</span>
                  <strong>
                    {formatDateTime(activeOrder.slaDueAt)}{" "}
                    {activeOrder.overdue && (
                      <Badge tone="danger" dot>
                        {t("cmms.wo.overdue")}
                      </Badge>
                    )}
                  </strong>
                </div>
              )}
            </div>
            {activeOrder.description && (
              <p className="detail-panel__description">{activeOrder.description}</p>
            )}
            {activeOrder.resolutionNote && (
              <p className="detail-panel__description">
                {t("cmms.wo.resolution")}: {activeOrder.resolutionNote}
              </p>
            )}
            {activeOrder.status === "completed" && activeOrder.orderType === "corrective" && (
              <div className="cmms-transition-row">
                <Button variant="secondary" size="sm" icon="download" onClick={() => { setReportOrder(activeOrder); setActiveOrder(null); }}>
                  چاپ گزارشنامه‌ی خرابی
                </Button>
              </div>
            )}
            <nav className="work-order-detail__nav" aria-label={t("cmms.wo.detailTitle")}>
              {([
                ["overview", "cmms.wo.section.overview", "file"],
                ["resources", "cmms.wo.section.resources", "layers"],
                ["attachments", "cmms.wo.section.attachments", "paperclip"],
                ["activity", "cmms.wo.section.activity", "activity"],
              ] as const).map(([section, label, icon]) => (
                <button
                  key={section}
                  type="button"
                  className={detailSection === section ? "is-active" : ""}
                  aria-pressed={detailSection === section}
                  onClick={() => jumpToDetailSection(section)}
                >
                  <Icon name={icon} size={15} />
                  <span>{t(label)}</span>
                </button>
              ))}
            </nav>
            <div
              className="detail-panel__description work-order-detail__section-title"
              id={`work-order-${activeOrder.id}-resources`}
            >
              <strong>{t("cmms.wave2.reserve.title")}</strong>
            </div>
            <div className="list-toolbar" style={{ marginBottom: 8 }}>
              <SelectInput
                aria-label={t("cmms.wave2.reserve.pick")}
                value={reservePartCode}
                onChange={(event) => setReservePartCode(event.target.value)}
                options={[
                  { value: "", label: t("cmms.wave2.reserve.pick") },
                  ...parts.map((part) => ({ value: part.code, label: `${part.code} — ${part.name} (موجودی ${part.quantityOnHand} ${part.unit})` })),
                ]}
              />
              <TextInput
                label=""
                aria-label={t("cmms.wave2.reserve.qty")}
                type="number"
                value={reserveQty}
                onChange={(event) => setReserveQty(event.target.value)}
              />
              <Button
                variant="primary"
                size="sm"
                icon="plus"
                disabled={!reservePartCode || !(parseInt(reserveQty, 10) > 0)}
                onClick={() => {
                  saveReservation({
                    id: newId("rsv"),
                    orderId: activeOrder.id,
                    partCode: reservePartCode,
                    quantity: parseInt(reserveQty, 10),
                    status: "active",
                    at: new Date().toISOString(),
                  });
                  setReservationsTick((tick) => tick + 1);
                  setReservePartCode("");
                  setReserveQty("1");
                  setToast(t("cmms.wave2.reserve.saved"));
                }}
              >
                {t("cmms.wave2.reserve.add")}
              </Button>
            </div>
            {(() => {
              const active = reservationsForOrder(listReservations(), activeOrder.id);
              if (!active.length) return <p className="muted-cell">{t("cmms.wave2.reserve.none")}</p>;
              return (
                <div className="reorder-list" style={{ marginBottom: 8 }}>
                  {active.map((reservation) => (
                    <div className="inspection-item" key={reservation.id}>
                      <span><Icon name="layers" size={14} /> <strong>{reservation.partCode}</strong> × {reservation.quantity}</span>
                      <div className="section-actions">
                        <Button variant="ghost" size="sm" icon="refresh" onClick={() => { closeReservation(reservation.id, "released"); setReservationsTick((tick) => tick + 1); setToast(t("cmms.wave2.reserve.released")); }}>
                          {t("cmms.wave2.reserve.release")}
                        </Button>
                        <Button variant="ghost" size="sm" icon="check" onClick={() => { closeReservation(reservation.id, "consumed"); setReservationsTick((tick) => tick + 1); setToast(t("cmms.wave2.reserve.consumed")); }}>
                          {t("cmms.wave2.reserve.consume")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}

            <div
              className="work-order-detail__attachments"
              id={`work-order-${activeOrder.id}-attachments`}
            >
              <PermissionGuard permission={PERMISSIONS.maintenanceAttachmentView}>
                <MaintenanceAttachments
                  targetType="workOrder"
                  targetId={activeOrder.id}
                  service={service}
                  onMessage={setToast}
                />
              </PermissionGuard>
            </div>

            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderRoute}>
              {(activeOrder.status === "submitted" || activeOrder.status === "routed") && (
                <Button
                  variant="secondary"
                  icon="send"
                  onClick={() => {
                    setRouteDepartment(activeOrder.department);
                    setRouteOrder(activeOrder);
                    setActiveOrder(null);
                  }}
                >
                  {t("cmms.wo.route")}
                </Button>
              )}
            </PermissionGuard>

            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderAssign}>
              {(activeOrder.status === "submitted" || activeOrder.status === "routed") && (
                <div className="cmms-transition-row">
                  <Button
                    variant="secondary"
                    icon="user"
                    onClick={() => {
                      setAssignOrder(activeOrder);
                      setActiveOrder(null);
                    }}
                  >
                    {t("cmms.wo.assign")}
                  </Button>
                  <Button
                    variant="secondary"
                    icon="sparkles"
                    onClick={() => {
                      const current = activeOrder;
                      setActiveOrder(null);
                      void autoAssign(current);
                    }}
                  >
                    {t("cmms.wo.autoAssign")}
                  </Button>
                </div>
              )}
            </PermissionGuard>

            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderEscalate}>
              {(activeOrder.status === "submitted" ||
                activeOrder.status === "routed" ||
                activeOrder.status === "assigned" ||
                activeOrder.status === "inProgress" ||
                activeOrder.status === "onHold") && (
                <Button
                  variant="secondary"
                  icon="send"
                  onClick={() => {
                    setEscalateNote("");
                    setEscalateOrder(activeOrder);
                    setActiveOrder(null);
                  }}
                >
                  {t("cmms.wo.escalate")}
                </Button>
              )}
            </PermissionGuard>

            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderApprove}>
              {activeOrder.status === "pendingApproval" && (
                <div className="cmms-transition-row">
                  <Button
                    variant="primary"
                    icon="check"
                    onClick={() => {
                      setDecisionNote("");
                      setApproveOrder(activeOrder);
                      setActiveOrder(null);
                    }}
                  >
                    {t("cmms.wo.approve")}
                  </Button>
                  <Button
                    variant="danger"
                    icon="close"
                    onClick={() => {
                      setDecisionNote("");
                      setRejectOrder(activeOrder);
                      setActiveOrder(null);
                    }}
                  >
                    {t("cmms.wo.reject")}
                  </Button>
                </div>
              )}
            </PermissionGuard>

            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderUpdate}>
              {NEXT_STATUSES[activeOrder.status].length > 0 && (
                <div className="cmms-transition-row">
                  {NEXT_STATUSES[activeOrder.status].map((target) => (
                    <Button
                      key={target}
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        const current = activeOrder;
                        if (target === "completed" && current.orderType === "corrective") {
                          openCompleteModal(current);
                          setActiveOrder(null);
                          return;
                        }
                        setActiveOrder(null);
                        void changeStatus(current, target);
                      }}
                    >
                      {t(`cmms.woStatus.${target}`)}
                    </Button>
                  ))}
                </div>
              )}
            </PermissionGuard>

            {/* تایمر کار — زمان واقعی حضور تکنسین، نه حدس پایان شیفت */}
            <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderLogTime}>
              <WorkTimerPanel
                workOrderId={activeOrder.id}
                technicianName={activeOrder.assignedToName || labourTechnician}
                onToast={(message) => setToast(message)}
                onLabourRecorded={() => {
                  void refreshCostSummary();
                }}
              />
            </PermissionGuard>

            <div className="cmms-transition-row">
              <Button
                variant="secondary"
                size="sm"
                icon="grid"
                onClick={() => setQrOrder(activeOrder)}
              >
                {t("qr.workOrder")}
              </Button>
            </div>

            {/* زمان و هزینه — ساعت‌کار تکنسین + هزینه‌ی قطعات روی هر درخواست */}
            <div className="cmms-timeline">
              <h4 className="cmms-timeline__title">{t("cmms.cost.section")}</h4>
              <PermissionGuard permission={PERMISSIONS.maintenanceCostsView}>
                <div className="detail-stats">
                  <div>
                    <span>{t("cmms.cost.totalHours")}</span>
                    <strong>{formatHours(labourHoursTotal)}</strong>
                  </div>
                  <div>
                    <span>{t("cmms.cost.labourCost")}</span>
                    <strong>{formatMoney(labourCostTotal)}</strong>
                  </div>
                  <div>
                    <span>{t("cmms.cost.partsCost")}</span>
                    <strong>{formatMoney(partsCostTotal)}</strong>
                  </div>
                  <div>
                    <span>{t("cmms.cost.totalCost")}</span>
                    <strong>{formatMoney(labourCostTotal + partsCostTotal)}</strong>
                  </div>
                </div>
              </PermissionGuard>
              <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderLogTime}>
                <div className="form-grid form-grid--compact">
                  <TextInput
                    label={t("cmms.cost.technician")}
                    required
                    value={labourTechnician}
                    onChange={(event) => setLabourTechnician(event.target.value)}
                  />
                  <TextInput
                    label={t("cmms.cost.hours")}
                    type="number"
                    min="0.01"
                    step="0.25"
                    value={labourHours}
                    onChange={(event) => setLabourHours(event.target.value)}
                  />
                  <TextInput
                    label={t("cmms.cost.hourlyRate")}
                    type="number"
                    min="0"
                    step="1000"
                    value={labourRate}
                    onChange={(event) => setLabourRate(event.target.value)}
                  />
                  <TextInput
                    label={t("cmms.cost.note")}
                    value={labourNote}
                    onChange={(event) => setLabourNote(event.target.value)}
                  />
                  <Button
                    variant="secondary"
                    icon="clock"
                    onClick={logLabour}
                    disabled={!labourTechnician.trim() || Number(labourHours) <= 0}
                  >
                    {t("cmms.cost.logTime")}
                  </Button>
                </div>
              </PermissionGuard>
              {labourEntries.length === 0 ? (
                <p className="detail-panel__description">{t("cmms.cost.entriesEmpty")}</p>
              ) : (
                <ol className="cmms-timeline__list">
                  {labourEntries.map((entry) => (
                    <li key={entry.id} className="cmms-timeline__item">
                      <span className="cmms-timeline__dot" />
                      <div className="cmms-timeline__body">
                        <div className="cmms-timeline__head">
                          <strong>{entry.technicianName}</strong>
                          <span>
                            {formatHours(entry.hours)} {t("cmms.cost.hours")}
                            {entry.hourlyRate > 0 && ` × ${formatMoney(entry.hourlyRate)}`}
                          </span>
                        </div>
                        <div className="cmms-timeline__meta">
                          <span>{formatDateTime(entry.workedAt)}</span>
                          {entry.totalCost > 0 && (
                            <span>
                              {t("cmms.cost.lineTotal")}: {formatMoney(entry.totalCost)}
                            </span>
                          )}
                          <PermissionGuard permission={PERMISSIONS.maintenanceWorkOrderLogTime}>
                            <Button
                              variant="ghost"
                              size="sm"
                              icon="xCircle"
                              onClick={() => void deleteLabour(entry.id)}
                            >
                              {t("cmms.cost.deleteEntry")}
                            </Button>
                          </PermissionGuard>
                        </div>
                        {entry.note && <p className="cmms-timeline__note">{entry.note}</p>}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div className="cmms-timeline">
              <h4 className="cmms-timeline__title">قطعات مصرفی</h4>
              <PermissionGuard permission={PERMISSIONS.maintenanceInventoryConsume}>
                <div className="form-grid form-grid--compact">
                  <QuickAddSelect
                    label="قطعه انبار"
                    value={consumePartId}
                    onChange={setConsumePartId}
                    addLabel="➕ افزودن قطعه‌ی جدید…"
                    onQuickAdd={() => setQuickPartOpen(true)}
                    options={[
                      { value: "", label: "انتخاب قطعه" },
                      ...parts
                        .filter((part) => part.quantityOnHand > 0)
                        .map((part) => ({
                          value: part.id,
                          label: `${part.code} — ${part.name} (${part.quantityOnHand} ${part.unit})`,
                        })),
                    ]}
                  />
                  <TextInput
                    label="مقدار مصرف"
                    type="number"
                    min="0.001"
                    step="0.001"
                    value={consumeQuantity}
                    onChange={(event) => setConsumeQuantity(event.target.value)}
                  />
                  <TextInput
                    label="یادداشت"
                    value={consumeNote}
                    onChange={(event) => setConsumeNote(event.target.value)}
                  />
                  <Button variant="secondary" icon="minus" onClick={consumePart}>
                    ثبت مصرف و کسر موجودی
                  </Button>
                </div>
              </PermissionGuard>
              {partUsage.length === 0 ? (
                <p className="detail-panel__description">هنوز قطعه‌ای برای این درخواست ثبت نشده است.</p>
              ) : (
                <ol className="cmms-timeline__list">
                  {partUsage.map((usage) => (
                    <li key={usage.id} className="cmms-timeline__item">
                      <span className="cmms-timeline__dot" />
                      <div className="cmms-timeline__body">
                        <div className="cmms-timeline__head">
                          <strong>{usage.partCode} — {usage.partName}</strong>
                          <span>{usage.quantity} {usage.unit}</span>
                        </div>
                        <div className="cmms-timeline__meta">
                          <span>{formatDateTime(usage.consumedAt)}</span>
                          {usage.unitCost > 0 && (
                            <span>
                              {t("cmms.cost.unitPrice")}: {formatMoney(usage.unitCost)}
                            </span>
                          )}
                          {usage.totalCost > 0 && (
                            <span>
                              {t("cmms.cost.lineTotal")}: {formatMoney(usage.totalCost)}
                            </span>
                          )}
                        </div>
                        {usage.note && <p className="cmms-timeline__note">{usage.note}</p>}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div
              className="cmms-timeline work-order-detail__activity"
              id={`work-order-${activeOrder.id}-activity`}
            >
              <h4 className="cmms-timeline__title">{t("cmms.wo.timeline")}</h4>
              {historyLoading ? (
                <p className="detail-panel__description">{t("cmms.common.loading")}</p>
              ) : history.length === 0 ? (
                <p className="detail-panel__description">{t("cmms.wo.timelineEmpty")}</p>
              ) : (
                <ol className="cmms-timeline__list">
                  {history.map((entry) => (
                    <li key={entry.id} className="cmms-timeline__item">
                      <span className="cmms-timeline__dot" />
                      <div className="cmms-timeline__body">
                        <div className="cmms-timeline__head">
                          <strong>{t(`cmms.historyAction.${entry.action}`)}</strong>
                          <span className="muted-cell">{formatDateTime(entry.createdAt)}</span>
                        </div>
                        <div className="cmms-timeline__meta">
                          {entry.fromStatus && entry.toStatus && (
                            <span>
                              {statusLabel(t, entry.fromStatus)}
                              {" → "}
                              {statusLabel(t, entry.toStatus)}
                            </span>
                          )}
                          {entry.actorName && <span>· {entry.actorName}</span>}
                        </div>
                        {entry.note && (
                          <p className="cmms-timeline__note">{entry.note}</p>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(escalateOrder)}
        title={t("cmms.wo.escalateTitle")}
        onClose={() => setEscalateOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEscalateOrder(null)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="primary" icon="send" onClick={escalate}>
              {t("cmms.wo.escalate")}
            </Button>
          </>
        }
      >
        <p className="detail-panel__description">{t("cmms.wo.escalateHelp")}</p>
        <TextInput
          label={t("cmms.wo.escalateNote")}
          value={escalateNote}
          onChange={(event) => setEscalateNote(event.target.value)}
        />
      </Modal>

      <Modal
        open={Boolean(approveOrder)}
        title={t("cmms.wo.approveTitle")}
        onClose={() => setApproveOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setApproveOrder(null)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="primary" icon="check" onClick={approve}>
              {t("cmms.wo.approve")}
            </Button>
          </>
        }
      >
        <p className="detail-panel__description">{t("cmms.wo.approveHelp")}</p>
        <p className="muted-cell">{t("cmms.wave1.failureOptional")}</p>
        <SelectInput
          label={t("cmms.wave1.failureCategory")}
          value={failureCategory}
          onChange={(event) => { setFailureCategory(event.target.value); setFailureReason(""); }}
          options={[
            { value: "", label: "—" },
            ...FAILURE_TREE.map((category) => ({ value: category.code, label: category.title })),
          ]}
        />
        {failureCategory && (
          <SelectInput
            label={t("cmms.wave1.failureReason")}
            value={failureReason}
            onChange={(event) => setFailureReason(event.target.value)}
            options={[
              { value: "", label: "—" },
              ...(FAILURE_TREE.find((category) => category.code === failureCategory)?.reasons ?? []).map((reason) => ({ value: reason.code, label: reason.title })),
            ]}
          />
        )}
        <TextArea
          label={t("cmms.wo.decisionNote")}
          value={decisionNote}
          onChange={(event) => setDecisionNote(event.target.value)}
          autoFocus
        />
      </Modal>

      <Modal
        open={Boolean(rejectOrder)}
        title={t("cmms.wo.rejectTitle")}
        onClose={() => setRejectOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRejectOrder(null)}>
              {t("cmms.common.cancel")}
            </Button>
            <Button variant="danger" icon="close" onClick={reject}>
              {t("cmms.wo.reject")}
            </Button>
          </>
        }
      >
        <p className="detail-panel__description">{t("cmms.wo.rejectHelp")}</p>
        <TextArea
          label={t("cmms.wo.decisionNote")}
          value={decisionNote}
          onChange={(event) => setDecisionNote(event.target.value)}
          autoFocus
        />
      </Modal>

      <ScannerModal
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        onResolved={(result) => {
          // A scanned work order opens right here; anything else navigates.
          if (result.kind !== "workOrder") return undefined;
          const found = orders.find((order) => order.id === result.id);
          if (found) {
            setActiveOrder(found);
            return undefined;
          }
          void refresh();
          setToast(result.title || t("scan.notFound"));
          return undefined;
        }}
      />

      {qrOrder && (
        <QrLabelModal
          open={Boolean(qrOrder)}
          onClose={() => setQrOrder(null)}
          kind="workOrder"
          targetId={qrOrder.id}
          title={t("qr.workOrder")}
          caption={qrOrder.title}
          subtitle={deviceNames.get(qrOrder.deviceId) ?? ""}
        />
      )}

      <QuickDeviceModal
        codingService={codingService}
        open={quickDeviceOpen}
        onClose={() => setQuickDeviceOpen(false)}
        onSave={saveQuickDevice}
        onCreated={setFormDevice}
      />

      <QuickPartModal
        open={quickPartOpen}
        onClose={() => setQuickPartOpen(false)}
        onSave={saveQuickPart}
        onCreated={setConsumePartId}
      />

      <Modal
        open={Boolean(completeOrder)}
        title={`تکمیل و بستن — گزارشنامه‌ی خرابی${completeOrder ? ` (${completeOrder.title})` : ""}`}
        onClose={() => setCompleteOrder(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCompleteOrder(null)}>{t("cmms.common.cancel")}</Button>
            <Button
              variant="primary"
              icon="check"
              disabled={Boolean(completeOrder?.orderType === "corrective" && !completeForm.repairScope)}
              onClick={() => void submitCompletion()}
            >
              ثبت گزارشنامه و بستن
            </Button>
          </>
        }
      >
        <div className="form-grid form-grid--two">
          <SelectInput
            label="نوع و علت خرابی (کد موج ۱)"
            value={completeForm.reasonCode}
            onChange={(event) => setCompleteField("reasonCode", event.target.value)}
            options={[
              { value: "", label: "— بدون کد —" },
              ...FAILURE_TREE.map((category) => ({
                value: category.code,
                label: category.title,
              })),
              ...FAILURE_TREE.flatMap((category) =>
                category.reasons.map((reason) => ({
                  value: reason.code,
                  label: `${category.title} / ${reason.title}`,
                })),
              ),
            ]}
          />
          <SelectInput
            label="خرابی تکراری بود؟"
            value={completeForm.repeatFailure ? "yes" : "no"}
            onChange={(event) => setCompleteField("repeatFailure", event.target.value === "yes")}
            options={[
              { value: "no", label: "خیر" },
              { value: "yes", label: "بله — دفعه‌ی قبلی هم به همین علت بود" },
            ]}
          />
          <TextArea
            label="علائم ظاهرشده (صدا، دود، لرزش، توقف…)"
            value={completeForm.failureSymptom}
            onChange={(event) => setCompleteField("failureSymptom", event.target.value)}
            rows={2}
          />
          <TextArea
            label="علت ریشه‌ای (تشخیص تکنسین)"
            value={completeForm.rootCause}
            onChange={(event) => setCompleteField("rootCause", event.target.value)}
            rows={2}
          />
          <TextArea
            label="اقدام انجام‌شده (تعمیر/تعویض)"
            value={completeForm.actionTaken}
            onChange={(event) => setCompleteField("actionTaken", event.target.value)}
            rows={2}
          />
          {completeOrder?.orderType === "corrective" && (
            <div className="detail-panel" style={{ gridColumn: "1 / -1", margin: 0 }}>
              <SelectInput
                label={t("cmms.wo.repairScope")}
                required
                value={completeForm.repairScope}
                onChange={(event) => {
                  setCompleteField("repairScope", event.currentTarget.value as RepairScope | "");
                  setRepairScopeSuggestionError("");
                }}
                options={[
                  { value: "", label: t("cmms.wo.repairScope.placeholder") },
                  { value: "unclassified", label: t("cmms.wo.repairScope.unclassified") },
                  { value: "minor", label: t("cmms.wo.repairScope.minor") },
                  { value: "major", label: t("cmms.wo.repairScope.major") },
                  { value: "overhaul", label: t("cmms.wo.repairScope.overhaul") },
                ]}
              />
              <p className="muted-cell">{t("cmms.wo.repairScope.humanConfirmation")}</p>
              <Button
                variant="secondary"
                icon="sparkles"
                disabled={suggestingRepairScope}
                onClick={() => void requestRepairScopeSuggestion()}
              >
                {suggestingRepairScope
                  ? t("cmms.wo.repairScope.suggesting")
                  : t("cmms.wo.repairScope.suggest")}
              </Button>
              {repairScopeSuggestionError && (
                <p className="field__message field__message--error" role="alert">
                  {repairScopeSuggestionError}
                </p>
              )}
              {repairScopeSuggestion && (
                <div className="detail-panel" aria-live="polite">
                  <div className="section-actions">
                    <strong>{t("cmms.wo.repairScope.suggestionTitle")}</strong>
                    <Badge tone={repairScopeSuggestion.confidence === "high" ? "success" : repairScopeSuggestion.confidence === "medium" ? "warning" : "neutral"}>
                      {t(`registry.lifecycle.confidence.${repairScopeSuggestion.confidence}`)}
                    </Badge>
                    <Badge tone="info">
                      {t(`cmms.wo.repairScope.${repairScopeSuggestion.suggestedScope}`)}
                    </Badge>
                    <Badge tone="neutral">
                      {t(`cmms.wo.repairScope.method.${repairScopeSuggestion.analysisMethod}` as Parameters<typeof t>[0])}
                    </Badge>
                  </div>
                  <ul className="registry-checklist">
                    {repairScopeSuggestion.reasons.map((reason, index) => (
                      <li key={`${index}-${reason}`}>{reason}</li>
                    ))}
                  </ul>
                  <Button
                    variant="primary"
                    size="sm"
                    icon="check"
                    onClick={() => {
                      setCompleteField("repairScope", repairScopeSuggestion.suggestedScope);
                      setRepairScopeSuggestionError("");
                    }}
                  >
                    {t("cmms.wo.repairScope.acceptSuggestion")}
                  </Button>
                </div>
              )}
            </div>
          )}
          <JalaliDatePicker
            label="تاریخ اتمام تعمیر"
            value={completeForm.repairDate}
            onChange={(value) => setCompleteField("repairDate", value)}
          />
          <div className="form-grid form-grid--two">
            <TextInput label="توقف (دقیقه)" type="number" value={completeForm.downtimeMinutes} onChange={(event) => setCompleteField("downtimeMinutes", event.target.value)} />
            <TextInput label="ساعت تعمیر" type="number" value={completeForm.labourHours} onChange={(event) => setCompleteField("labourHours", event.target.value)} />
            <TextInput label="هزینه‌ی دستمزد (ریال)" type="number" value={completeForm.labourCost} onChange={(event) => setCompleteField("labourCost", event.target.value)} />
            <TextInput label="هزینه‌ی قطعات (ریال)" type="number" value={completeForm.partsCost} onChange={(event) => setCompleteField("partsCost", event.target.value)} />
          </div>
          <TextArea
            label={t("cmms.wo.resolution")}
            value={completeForm.resolutionNote}
            onChange={(event) => setCompleteField("resolutionNote", event.target.value)}
            rows={2}
          />
        </div>
      </Modal>

      {reportOrder && (
        <Modal
          open
          title={`گزارشنامه‌ی رسمی خرابی — ${reportOrder.title}`}
          onClose={() => setReportOrder(null)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setReportOrder(null)}>{t("cmms.common.close")}</Button>
              <Button variant="primary" icon="download" onClick={() => window.print()}>چاپ گزارشنامه</Button>
            </>
          }
        >
          <div className="breakdown-sheet" id="breakdown-sheet">
            <h2 className="breakdown-sheet__title">گزارشنامه‌ی خرابی (CMMS)</h2>
            <table className="breakdown-sheet__table">
              <tbody>
                <tr><td>عنوان اقدام</td><td>{reportOrder.title}</td></tr>
                <tr><td>کد درخواست کار</td><td>{reportOrder.id.slice(0, 8).toUpperCase()}</td></tr>
                <tr><td>تاریخ ثبت</td><td>{reportOrder.createdAt ? (() => { const d = new Date(reportOrder.createdAt); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("fa-IR"); })() : "—"}</td></tr>
                <tr><td>نوع / وضعیت</td><td>{reportOrder.orderType === "corrective" ? "خرابی (اصلاحی)" : reportOrder.orderType} / {reportOrder.status}</td></tr>
                <tr><td>کد و علت خرابی</td><td>{reportOrder.failureType || breakdownSymptom(reportOrder.resolutionNote) || "—"}</td></tr>
                <tr><td>علائم</td><td>{reportOrder.failureSymptom || "—"}</td></tr>
                <tr><td>علت ریشه‌ای</td><td>{reportOrder.rootCause || "—"}</td></tr>
                <tr><td>اقدام انجام‌شده</td><td>{reportOrder.actionTaken || reportOrder.resolutionNote || "—"}</td></tr>
                <tr><td>اتمام تعمیر / توقف</td><td>{`${reportOrder.repairFinishedAt ? reportOrder.repairFinishedAt.slice(0, 10) : "—"}${reportOrder.downtimeMinutes ? ` — ${formatNumber(reportOrder.downtimeMinutes, "fa")} دقیقه توقف` : ""}`}</td></tr>
                <tr><td>ساعت و هزینه</td><td>{`${formatNumber((reportOrder.labourHours ?? 0), "fa")} ساعت / دستمزد ${formatNumber((reportOrder.labourCost ?? 0), "fa")} + قطعات ${formatNumber((reportOrder.partsCost ?? 0), "fa")} ریال`}</td></tr>
                <tr><td>تکنسین</td><td>{reportOrder.assignedToName || "—"}</td></tr>
                <tr><td>خروج از ابتدای گزارشنامه</td><td> </td></tr>
              </tbody>
            </table>
            <div className="breakdown-sheet__signature">
              <div>امضای تعمیرکار: ______________</div>
              <div>امضای سرپرست تعمیرات: ______________</div>
            </div>
          </div>
        </Modal>
      )}

      {toast && <Toast message={toast} sticker={toast === t("cmms.wo.createSuccess") ? <ContextSticker kind="complete" size="xs" /> : undefined} onClose={() => setToast("")} />}
    </div>
  );
}

function WorkOrderBoard({
  orders,
  onOpen,
  deviceNames,
}: {
  orders: WorkOrder[];
  onOpen: (order: WorkOrder) => void;
  deviceNames: Map<string, string>;
}): JSX.Element {
  const { t } = useLocalization();
  const boardColumns: WorkOrderStatus[] = [
    "submitted",
    "routed",
    "assigned",
    "inProgress",
    "onHold",
    "pendingApproval",
    "completed",
    "cancelled",
  ];
  return (
    <div className="kanban cmms-work-order-board" aria-label={t("cmms.wo.board")}>
      {boardColumns.map((column) => {
        const columnOrders = orders.filter((order) => order.status === column);
        return (
          <section className="kanban-column" data-status={column} key={column}>
            <header>
              <h3>{t(`cmms.woStatus.${column}`)}</h3>
              <span className="kanban-column__count">{columnOrders.length}</span>
            </header>
            <div className="kanban-column__body">
              {columnOrders.length === 0 ? (
                <span className="kanban-column__empty">{t("cmms.wo.board.empty")}</span>
              ) : (
                columnOrders.map((order) => (
                  <button
                    type="button"
                    className="task-card"
                    key={order.id}
                    onClick={() => onOpen(order)}
                  >
                    <div className="task-card__top">
                      <Badge tone={priorityTone(order.priority)}>
                        {t(`cmms.priority.${order.priority}`)}
                      </Badge>
                      {order.overdue && (
                        <Badge tone="danger" dot className="task-card__overdue">
                          {t("cmms.wo.overdue")}
                        </Badge>
                      )}
                    </div>
                    <strong className="task-card__title">{order.title}</strong>
                    <span className="task-card__device">
                      <Icon name="cpu" size={13} />
                      <span>{deviceNames.get(order.deviceId) ?? order.deviceId}</span>
                    </span>
                    <div className="task-card__bottom">
                      <span className="task-card__assignee">
                        <Avatar
                          name={order.assignedToName || order.requestedByName || "?"}
                          size="sm"
                          tone="purple"
                        />
                        <span>{order.assignedToName || t("cmms.common.none")}</span>
                      </span>
                      <Badge tone="neutral" className="work-order-type-badge"><ContextSticker kind={order.orderType} size="xs" />{t(`cmms.type.${order.orderType}`)}</Badge>
                    </div>
                    <span className="task-card__date">
                      <Icon name={order.slaDueAt ? "clock" : "calendar"} size={13} />
                      <span>{t(order.slaDueAt ? "cmms.wo.slaDue" : "cmms.wo.createdAt")}</span>
                      <time dateTime={order.slaDueAt ?? order.createdAt}>
                        {formatJalali(order.slaDueAt ?? order.createdAt)}
                      </time>
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
