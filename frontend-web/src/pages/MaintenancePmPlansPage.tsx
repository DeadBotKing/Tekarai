import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useApiClient } from "../core/api/apiContext";
import { useLocalization } from "../core/localization/localizationContext";
import { runtimeConfig } from "../app/configuration/runtimeConfig";
import { createMaintenanceService } from "../features/maintenance/maintenanceService";
import { createRegistryService, type SavePmPlanInput } from "../features/maintenance/registryService";
import { createDemoRegistryService } from "../features/maintenance/registryDemoData";
import { deviceProfilePath } from "../features/maintenance/deviceQr";
import { mergeOptions } from "../features/maintenance/optionCatalog";
import { triggerDownload } from "../core/files/downloadUtils";
import {
  MAINTENANCE_DEPARTMENTS,
  PM_FREQUENCY_UNITS,
  type MaintenanceDepartment,
  type MaintenanceDevice,
  type MaintenancePersonnel,
  type PmFrequencyUnit,
  type PmPlan,
  type PmScheduleItem,
  type PmScheduleMode,
} from "../shared/types/domain";
import { DataTable, type DataTableColumn } from "../shared/components/DataTable";
import { Modal, Toast } from "../shared/components/overlays";
import {
  Badge,
  Button,
  Card,
  MetricCard,
  SectionHeader,
  SelectInput,
  TextArea,
  TextInput,
} from "../shared/components/primitives";
import { JalaliDatePicker } from "../shared/components/JalaliDatePicker";
import { CreatableSelect } from "../shared/components/CreatableSelect";
import {
  JALALI_MONTHS,
  formatJalali,
  isoToJalaliParts,
  jalaliMonthLength,
  jalaliPartsToIso,
  toPersianDigits,
  todayIso,
} from "../core/localization/jalali";
import { taxonomyLabel } from "../core/localization/taxonomyLabel";

/**
 * برنامه‌های PM — every PM plan of every device on one page.
 *
 * The device profile keeps its own PM tab (history + «ثبت اجرا»); this page is
 * the planner's view: what is due this month, what is done and by whom, what
 * is overdue, and which devices still have no plan at all. Plans can be
 * created and edited here; recording an execution opens the device profile.
 */

type MonthStatus = "done" | "overdue" | "today" | "thisMonth" | "later" | "undated";

interface PlanRow {
  item: PmScheduleItem;
  line: string;
  status: MonthStatus;
  doneOn: string;
  doneBy: string;
}

type PlanForm = SavePmPlanInput & { checklistText: string };

const STATUS_LABEL: Record<MonthStatus, string> = {
  done: "انجام شد (این ماه)",
  overdue: "عقب‌افتاده",
  today: "موعد امروز",
  thisMonth: "موعد این ماه",
  later: "ماه‌های بعد",
  undated: "بدون تاریخ",
};
const STATUS_TONE: Record<MonthStatus, "success" | "danger" | "warning" | "info" | "neutral"> = {
  done: "success",
  overdue: "danger",
  today: "warning",
  thisMonth: "info",
  later: "neutral",
  undated: "warning",
};
const STATUS_ORDER: Record<MonthStatus, number> = { overdue: 0, today: 1, thisMonth: 2, undated: 3, done: 4, later: 5 };

/** Far enough ahead that every active plan's current cycle is in the feed. */
const HORIZON_DAYS = 1100;

const emptyForm = (): PlanForm => ({
  title: "",
  discipline: "mechanical",
  description: "",
  checklist: [],
  checklistText: "",
  frequencyEvery: 1,
  frequencyUnit: "month",
  estimatedMinutes: 30,
  responsibleName: "",
  active: true,
  scheduleMode: "monthlyDate",
  startOn: todayIso(),
  responsiblePersonnelId: "",
});

const addDays = (iso: string, days: number): string => {
  const date = new Date(`${iso}T00:00:00`);
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
};

/** 1-VI-01-FILL-01 -> 1-VI-01 (building-unit-line); anything else -> "". */
const lineOf = (code: string): string => {
  const match = /^(\d-[A-Z]{2}-\d{2})-/.exec((code || "").toUpperCase());
  return match ? match[1] : "";
};

/** Unit codes of the equipment coding (ساختمان-واحد-خط-شناسه-شمارنده). */
const UNIT_NAMES: Record<string, string> = {
  VI: "ویال", AM: "آمپول", SA: "جامدات", SO: "سافت ژل", ED: "قطره چشمی", SY: "شربت", BF: "BFS",
  AC: "آنتی‌کنسر", DR: "قطره خوراکی", FD: "فریزدرایر", WT: "آب‌سازی", UT: "موتورخانه", HV: "هواساز",
  EL: "برق", LA: "آزمایشگاه", WA: "انبار", BU: "ساختمانی", BX: "بوتاکس", SU: "سوسپانسیون",
};

const ltr = (text: string): JSX.Element => <bdi dir="ltr">{text}</bdi>;

const ruleText = (item: PmScheduleItem, unitLabel: (days: number) => string): string => {
  if (item.scheduleMode === "monthlyDate" && item.dayOfMonth) {
    const months = Math.max(1, Math.round((item.periodDays || 30) / 30));
    const every = months > 1 ? `هر ${toPersianDigits(months)} ماه` : "هر ماه";
    return `${every}، روز ${toPersianDigits(item.dayOfMonth)}`;
  }
  return item.periodDays ? unitLabel(item.periodDays) : "—";
};

export function MaintenancePmPlansPage(): JSX.Element {
  const { t } = useLocalization();
  const navigate = useNavigate();
  const api = useApiClient();
  const registry = useMemo(
    () => (runtimeConfig.demoMode ? createDemoRegistryService() : createRegistryService(api)),
    [api],
  );
  const maintenance = useMemo(() => createMaintenanceService(api), [api]);

  const today = todayIso();
  const todayParts = isoToJalaliParts(today) ?? [1405, 10, 1];
  const monthStart = jalaliPartsToIso(todayParts[0], todayParts[1], 1);
  const monthEnd = jalaliPartsToIso(todayParts[0], todayParts[1], jalaliMonthLength(todayParts[0], todayParts[1]));
  const monthTitle = `${JALALI_MONTHS[todayParts[1] - 1]} ${toPersianDigits(todayParts[0])}`;

  const [plans, setPlans] = useState<PmScheduleItem[]>([]);
  const [runs, setRuns] = useState<PmScheduleItem[]>([]);
  const [devices, setDevices] = useState<MaintenanceDevice[]>([]);
  const [personnel, setPersonnel] = useState<MaintenancePersonnel[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [toast, setToast] = useState("");

  const [view, setView] = useState<"plans" | "uncovered">("plans");
  const [search, setSearch] = useState("");
  const [lineFilter, setLineFilter] = useState("");
  const [disciplineFilter, setDisciplineFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | MonthStatus | "due">("");

  const [modalOpen, setModalOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<PmPlan | null>(null);
  const [formDeviceId, setFormDeviceId] = useState("");
  const [form, setForm] = useState<PlanForm>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError("");
    try {
      const [planFeed, runFeed, deviceList, people] = await Promise.all([
        registry.getPmSchedule({ fromDate: today, toDate: addDays(today, HORIZON_DAYS) }),
        registry.getPmSchedule({ fromDate: monthStart, toDate: monthEnd, include: "executions" }),
        maintenance.listDevices().catch(() => [] as MaintenanceDevice[]),
        registry.listPersonnel().catch(() => [] as MaintenancePersonnel[]),
      ]);
      setPlans(planFeed.filter((item) => item.source === "plan" && !item.projected));
      setRuns(runFeed.filter((item) => item.source === "execution"));
      setDevices(deviceList.filter((device) => device.status !== "retired"));
      setPersonnel(people);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "بارگذاری برنامه‌ها انجام نشد.");
    } finally {
      setLoading(false);
    }
  }, [registry, maintenance, today, monthStart, monthEnd]);

  useEffect(() => {
    void load();
  }, [load]);

  const unitLabel = useCallback(
    (days: number): string => {
      if (days % 365 === 0) return `هر ${toPersianDigits(days / 365)} سال`;
      if (days % 30 === 0) return `هر ${toPersianDigits(days / 30)} ماه`;
      if (days % 7 === 0) return `هر ${toPersianDigits(days / 7)} هفته`;
      return `هر ${toPersianDigits(days)} روز`;
    },
    [],
  );

  const rows: PlanRow[] = useMemo(() => {
    const lastRun = new Map<string, PmScheduleItem>();
    for (const run of runs) {
      const seen = lastRun.get(run.planId);
      if (!seen || run.dueOn > seen.dueOn) lastRun.set(run.planId, run);
    }
    return plans.map((item) => {
      const run = lastRun.get(item.planId);
      let status: MonthStatus;
      if (run) status = "done";
      else if (item.overdue) status = "overdue";
      else if (!item.dueOn) status = "undated";
      else if (item.dueOn === today) status = "today";
      else if (item.dueOn <= monthEnd) status = "thisMonth";
      else status = "later";
      return {
        item,
        line: lineOf(item.deviceCode),
        status,
        doneOn: run?.dueOn ?? "",
        doneBy: run?.performedByName ?? "",
      };
    });
  }, [plans, runs, today, monthEnd]);

  const lineTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const code of [...devices.map((device) => device.code), ...plans.map((item) => item.deviceCode)]) {
      const line = lineOf(code);
      if (!line || titles.has(line)) continue;
      const [, unit, number] = line.split("-");
      titles.set(line, UNIT_NAMES[unit] ? `${UNIT_NAMES[unit]} ${toPersianDigits(Number(number))}` : "");
    }
    return titles;
  }, [devices, plans]);

  const lineOptions = useMemo(() => {
    const lines = new Set<string>([...lineTitles.keys(), ...rows.map((row) => row.line).filter(Boolean)]);
    return [...lines].sort().map((line) => ({
      value: line,
      label: lineTitles.get(line) ? `${line} — ${lineTitles.get(line)}` : line,
    }));
  }, [lineTitles, rows]);

  const coveredDeviceIds = useMemo(() => new Set(plans.map((item) => item.deviceId)), [plans]);
  const uncovered = useMemo(
    () =>
      devices
        .filter((device) => !coveredDeviceIds.has(device.id))
        .filter((device) => !lineFilter || lineOf(device.code) === lineFilter)
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
    [devices, coveredDeviceIds, lineFilter],
  );

  const counts = useMemo(() => {
    const result = { done: 0, overdue: 0, due: 0, undated: 0 };
    for (const row of rows) {
      if (row.status === "done") result.done += 1;
      if (row.status === "overdue") result.overdue += 1;
      if (row.status === "today" || row.status === "thisMonth") result.due += 1;
      if (row.status === "undated") result.undated += 1;
    }
    return result;
  }, [rows]);

  const visibleRows = useMemo(
    () =>
      rows
        .filter((row) => !lineFilter || row.line === lineFilter)
        .filter((row) => !disciplineFilter || row.item.discipline === disciplineFilter)
        .filter((row) => {
          if (!statusFilter) return true;
          if (statusFilter === "due") return row.status === "today" || row.status === "thisMonth";
          return row.status === statusFilter;
        })
        .sort(
          (a, b) =>
            STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
            (a.item.dueOn || "9999").localeCompare(b.item.dueOn || "9999") ||
            a.item.deviceCode.localeCompare(b.item.deviceCode, undefined, { numeric: true }),
        ),
    [rows, lineFilter, disciplineFilter, statusFilter],
  );

  const disciplineLabel = (value: string): string =>
    value ? taxonomyLabel(t, "cmms.department.", value) : "—";

  const openCreate = (deviceId = ""): void => {
    setEditingPlan(null);
    setFormDeviceId(deviceId);
    setForm(emptyForm());
    setModalOpen(true);
  };

  const openEdit = async (row: PlanRow): Promise<void> => {
    try {
      const devicePlans = await registry.listPmPlans(row.item.deviceId);
      const plan = devicePlans.find((candidate) => candidate.id === row.item.planId);
      if (!plan) {
        setToast("این برنامه پیدا نشد؛ صفحه را تازه کنید.");
        return;
      }
      setEditingPlan(plan);
      setFormDeviceId(plan.deviceId);
      setForm({
        title: plan.title,
        discipline: plan.discipline,
        description: plan.description,
        checklist: plan.checklist,
        checklistText: plan.checklist.join("\n"),
        frequencyEvery: plan.frequencyEvery,
        frequencyUnit: plan.frequencyUnit,
        estimatedMinutes: plan.estimatedMinutes,
        responsibleName: plan.responsibleName,
        active: plan.active,
        scheduleMode: plan.scheduleMode ?? "interval",
        startOn: plan.startOn ?? "",
        responsiblePersonnelId: plan.responsiblePersonnelId ?? "",
      });
      setModalOpen(true);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "برنامه باز نشد.");
    }
  };

  const save = async (): Promise<void> => {
    if (!editingPlan && !formDeviceId) {
      setToast("دستگاه را انتخاب کنید.");
      return;
    }
    if (!form.title.trim()) {
      setToast(t("registry.common.required"));
      return;
    }
    if (form.scheduleMode === "monthlyDate" && !form.startOn) {
      setToast("برای برنامهٔ تاریخ ثابت، تاریخ شروع را انتخاب کنید؛ روزِ ماه از همین تاریخ گرفته می‌شود.");
      return;
    }
    const payload: SavePmPlanInput = {
      title: form.title.trim(),
      discipline: form.discipline,
      description: form.description ?? "",
      checklist: form.checklistText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      frequencyEvery: Number(form.frequencyEvery) || 1,
      frequencyUnit: form.frequencyUnit,
      estimatedMinutes: Number(form.estimatedMinutes) || 0,
      responsibleName: form.responsibleName ?? "",
      active: form.active ?? true,
      scheduleMode: form.scheduleMode ?? "interval",
      startOn: form.startOn ?? "",
      responsiblePersonnelId: form.responsiblePersonnelId ?? "",
    };
    setSaving(true);
    try {
      if (editingPlan) await registry.updatePmPlan(editingPlan.id, payload);
      else await registry.createPmPlan(formDeviceId, payload);
      setModalOpen(false);
      setToast(t("registry.pm.saved"));
      await load();
    } catch (error) {
      setToast(error instanceof Error ? error.message : t("registry.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const downloadExcel = async (): Promise<void> => {
    if (runtimeConfig.demoMode) return;
    setDownloading(true);
    try {
      const blob = await registry.downloadPmScheduleExport("xlsx", {
        fromDate: today,
        toDate: addDays(today, HORIZON_DAYS),
        discipline: disciplineFilter || undefined,
      });
      triggerDownload(blob, `pm-plans-${todayParts[0]}-${todayParts[1]}.xlsx`);
      setToast(t("cmms.export.ready"));
    } catch {
      setToast(t("cmms.export.failed"));
    } finally {
      setDownloading(false);
    }
  };

  const openProfile = (deviceId: string): void => {
    void navigate(`${deviceProfilePath(deviceId)}?tab=pm`);
  };

  const columns: DataTableColumn<PlanRow>[] = [
    {
      key: "device",
      label: "دستگاه",
      accessor: (row) => `${row.item.deviceCode} ${row.item.deviceName}`,
      render: (row) => (
        <div>
          <div style={{ fontWeight: 600 }}>{ltr(row.item.deviceCode)}</div>
          <div style={{ fontSize: "0.85em", opacity: 0.75 }}>
            {row.item.deviceName}
            {row.line && lineTitles.get(row.line) ? ` · ${lineTitles.get(row.line)}` : ""}
          </div>
        </div>
      ),
      sortable: true,
    },
    {
      key: "title",
      label: "عنوان برنامه",
      accessor: (row) => row.item.title,
      sortable: true,
    },
    {
      key: "discipline",
      label: "رشته",
      accessor: (row) => disciplineLabel(row.item.discipline),
      sortable: true,
    },
    {
      key: "rule",
      label: "تکرار",
      accessor: (row) => ruleText(row.item, unitLabel),
    },
    {
      key: "due",
      label: "موعد بعدی",
      accessor: (row) => row.item.dueOn || "",
      render: (row) => (row.item.dueOn ? formatJalali(row.item.dueOn, { style: "short" }) : "—"),
      sortable: true,
    },
    {
      key: "status",
      label: `وضعیت ${JALALI_MONTHS[todayParts[1] - 1]}`,
      accessor: (row) => STATUS_LABEL[row.status],
      render: (row) => (
        <div>
          <Badge tone={STATUS_TONE[row.status]} dot>
            {STATUS_LABEL[row.status]}
          </Badge>
          {row.status === "done" && (
            <div style={{ fontSize: "0.8em", opacity: 0.75, marginTop: 4 }}>
              {formatJalali(row.doneOn, { style: "short" })}
              {row.doneBy ? ` — ${row.doneBy}` : ""}
            </div>
          )}
        </div>
      ),
      sortable: true,
    },
    {
      key: "responsible",
      label: "مجری",
      accessor: (row) => row.item.responsibleName || "—",
      sortable: true,
    },
    {
      key: "actions",
      label: "",
      render: (row) => (
        <div className="cmms-header-actions" onClick={(event) => event.stopPropagation()}>
          <Button variant="primary" icon="check" onClick={() => openProfile(row.item.deviceId)}>
            ثبت انجام
          </Button>
          <Button variant="ghost" icon="edit" onClick={() => void openEdit(row)}>
            ویرایش
          </Button>
        </div>
      ),
    },
  ];

  const uncoveredColumns: DataTableColumn<MaintenanceDevice>[] = [
    {
      key: "code",
      label: "کد دستگاه",
      accessor: (device) => device.code,
      render: (device) => <span style={{ fontWeight: 600 }}>{ltr(device.code)}</span>,
      sortable: true,
    },
    { key: "name", label: "نام دستگاه", accessor: (device) => device.name, sortable: true },
    {
      key: "line",
      label: "خط",
      accessor: (device) => lineTitles.get(lineOf(device.code)) || lineOf(device.code) || "—",
      sortable: true,
    },
    {
      key: "actions",
      label: "",
      render: (device) => (
        <div className="cmms-header-actions" onClick={(event) => event.stopPropagation()}>
          <Button variant="primary" icon="plus" onClick={() => openCreate(device.id)}>
            ساخت برنامه
          </Button>
          <Button variant="ghost" icon="file" onClick={() => openProfile(device.id)}>
            پروفایل
          </Button>
        </div>
      ),
    },
  ];

  const deviceOptions = useMemo(
    () =>
      [...devices]
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
        .map((device) => ({
          value: device.id,
          label: `\u2066${device.code}\u2069 — ${device.name}${coveredDeviceIds.has(device.id) ? "" : "  (بدون برنامه)"}`,
        })),
    [devices, coveredDeviceIds],
  );
  const editingDevice = devices.find((device) => device.id === formDeviceId);

  const filters = (
    <div className="form-grid form-grid--compact" style={{ alignItems: "end", marginBottom: 12 }}>
      <TextInput
        label="جستجو"
        placeholder="کد یا نام دستگاه، عنوان برنامه، مجری…"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <SelectInput
        label="خط"
        value={lineFilter}
        onChange={(event) => setLineFilter(event.target.value)}
        options={[{ value: "", label: "همه خطوط" }, ...lineOptions]}
      />
      {view === "plans" && (
        <>
          <SelectInput
            label="رشته"
            value={disciplineFilter}
            onChange={(event) => setDisciplineFilter(event.target.value)}
            options={[
              { value: "", label: "همه رشته‌ها" },
              ...mergeOptions({
                canonical: MAINTENANCE_DEPARTMENTS,
                translate: (department) => taxonomyLabel(t, "cmms.department.", department),
                fromData: plans.map((item) => item.discipline).filter(Boolean),
                catalogKey: "pm.discipline",
                current: disciplineFilter,
              }),
            ]}
          />
          <SelectInput
            label={`وضعیت ${JALALI_MONTHS[todayParts[1] - 1]}`}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
            options={[
              { value: "", label: "همه" },
              { value: "due", label: "موعد این ماه (انجام‌نشده)" },
              { value: "overdue", label: STATUS_LABEL.overdue },
              { value: "done", label: STATUS_LABEL.done },
              { value: "undated", label: STATUS_LABEL.undated },
              { value: "later", label: STATUS_LABEL.later },
            ]}
          />
        </>
      )}
    </div>
  );

  return (
    <div className="page">
      <SectionHeader
        eyebrow={t("nav.maintenance")}
        title="برنامه‌های PM"
        subtitle={`همه برنامه‌های PM همه دستگاه‌ها در یک جا — وضعیت ${monthTitle}، ساخت و ویرایش برنامه. ثبت انجام PM از پروفایل همان دستگاه.`}
        actions={
          <div className="cmms-header-actions">
            {!runtimeConfig.demoMode && (
              <Button variant="secondary" icon="table" disabled={downloading} onClick={() => void downloadExcel()}>
                {t("cmms.export.excel")}
              </Button>
            )}
            <Button variant="secondary" icon="calendar" onClick={() => void navigate("/app/maintenance/pm-calendar")}>
              تقویم PM
            </Button>
            <Button variant="primary" icon="plus" onClick={() => openCreate()}>
              برنامهٔ جدید
            </Button>
          </div>
        }
      />

      <div className="metric-grid">
        <MetricCard
          label={`موعد ${JALALI_MONTHS[todayParts[1] - 1]} (انجام‌نشده)`}
          value={toPersianDigits(counts.due)}
          icon="clock"
          tone="purple"
          onClick={() => { setView("plans"); setStatusFilter("due"); }}
        />
        <MetricCard
          label={`انجام‌شده در ${JALALI_MONTHS[todayParts[1] - 1]}`}
          value={toPersianDigits(counts.done)}
          icon="check"
          tone="green"
          onClick={() => { setView("plans"); setStatusFilter("done"); }}
        />
        <MetricCard
          label="عقب‌افتاده"
          value={toPersianDigits(counts.overdue)}
          icon="warning"
          tone={counts.overdue > 0 ? "orange" : "green"}
          onClick={() => { setView("plans"); setStatusFilter("overdue"); }}
        />
        <MetricCard
          label="دستگاه بدون برنامه"
          value={toPersianDigits(devices.filter((device) => !coveredDeviceIds.has(device.id)).length)}
          icon="layers"
          tone={devices.some((device) => !coveredDeviceIds.has(device.id)) ? "amber" : "green"}
          onClick={() => setView("uncovered")}
        />
      </div>

      <Card className="content-card" padding="md">
        <div className="cmms-header-actions" style={{ marginBottom: 12 }}>
          <Button variant={view === "plans" ? "primary" : "secondary"} icon="calendar" onClick={() => setView("plans")}>
            برنامه‌ها ({toPersianDigits(rows.length)})
          </Button>
          <Button variant={view === "uncovered" ? "primary" : "secondary"} icon="layers" onClick={() => setView("uncovered")}>
            دستگاه‌های بدون برنامه ({toPersianDigits(devices.filter((device) => !coveredDeviceIds.has(device.id)).length)})
          </Button>
        </div>
        {filters}
        {view === "plans" ? (
          <DataTable
            columns={columns}
            data={visibleRows}
            rowKey={(row) => row.item.id}
            search={search}
            pageSize={25}
            loading={loading}
            error={loadError ? { title: "بارگذاری نشد", description: loadError } : undefined}
            exportName="pm-plans"
            empty={{
              title: rows.length === 0 ? "هنوز برنامهٔ PMی ثبت نشده" : "برنامه‌ای با این فیلترها نیست",
              description: rows.length === 0 ? "با «برنامهٔ جدید» یا از تب «دستگاه‌های بدون برنامه» شروع کنید." : undefined,
            }}
            onRowClick={(row) => openProfile(row.item.deviceId)}
          />
        ) : (
          <DataTable
            columns={uncoveredColumns}
            data={uncovered}
            rowKey={(device) => device.id}
            search={search}
            pageSize={25}
            loading={loading}
            exportName="devices-without-pm"
            empty={{ title: "همه دستگاه‌ها برنامهٔ PM دارند" }}
          />
        )}
      </Card>

      <Modal
        open={modalOpen}
        wide
        title={editingPlan ? t("registry.pm.editTitle") : t("registry.pm.createTitle")}
        description={editingDevice ? `\u2066${editingDevice.code}\u2069 — ${editingDevice.name}` : undefined}
        onClose={() => setModalOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setModalOpen(false)}>
              {t("registry.common.cancel")}
            </Button>
            <Button variant="primary" icon="check" loading={saving} onClick={() => void save()}>
              {t("registry.common.save")}
            </Button>
          </>
        }
      >
        {!editingPlan && (
          <SelectInput
            label="دستگاه"
            required
            value={formDeviceId}
            onChange={(event) => setFormDeviceId(event.target.value)}
            options={[{ value: "", label: "— دستگاه را انتخاب کنید —" }, ...deviceOptions]}
          />
        )}
        <TextInput
          label={t("registry.pm.planTitle")}
          required
          value={form.title}
          onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
        />
        <div className="form-grid form-grid--compact">
          <CreatableSelect
            label={t("registry.pm.discipline")}
            value={form.discipline}
            onChange={(value) => setForm((current) => ({ ...current, discipline: value as MaintenanceDepartment }))}
            catalogKey="pm.discipline"
            canonical={MAINTENANCE_DEPARTMENTS}
            options={mergeOptions({
              canonical: MAINTENANCE_DEPARTMENTS,
              translate: (department) => taxonomyLabel(t, "cmms.department.", department),
              fromData: plans.map((item) => item.discipline).filter(Boolean),
              catalogKey: "pm.discipline",
              current: form.discipline,
            })}
          />
          <SelectInput
            label="نوع زمان‌بندی"
            value={form.scheduleMode ?? "interval"}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                scheduleMode: event.target.value as PmScheduleMode,
                frequencyUnit: event.target.value === "monthlyDate" ? "month" : current.frequencyUnit,
              }))
            }
            options={[
              { value: "monthlyDate", label: "تاریخ ثابت ماهانه (مثلاً هر ماه روز ۱۰)" },
              { value: "interval", label: "بازه‌ای (n روز پس از آخرین اجرا)" },
            ]}
          />
          <JalaliDatePicker
            label={form.scheduleMode === "monthlyDate" ? "تاریخ اولین PM (روز ماه از این تاریخ)" : "تاریخ اولین PM"}
            value={form.startOn ?? ""}
            onChange={(value) => setForm((current) => ({ ...current, startOn: value }))}
            required={form.scheduleMode === "monthlyDate"}
            hint={
              form.scheduleMode === "monthlyDate"
                ? "اجرای دیرتر یا زودتر، تاریخ ماه بعد را جابه‌جا نمی‌کند."
                : "تا اولین «ثبت اجرا»، موعد از همین تاریخ است."
            }
          />
          <TextInput
            label={form.scheduleMode === "monthlyDate" ? "هر چند ماه یک بار" : t("registry.pm.frequencyEvery")}
            type="number"
            value={String(form.frequencyEvery)}
            onChange={(event) => setForm((current) => ({ ...current, frequencyEvery: Number(event.target.value) || 1 }))}
          />
          {form.scheduleMode !== "monthlyDate" && (
            <SelectInput
              label={t("registry.pm.frequencyUnit")}
              value={form.frequencyUnit}
              onChange={(event) =>
                setForm((current) => ({ ...current, frequencyUnit: event.target.value as PmFrequencyUnit }))
              }
              options={PM_FREQUENCY_UNITS.map((unit) => ({ value: unit, label: t(`registry.pm.unit.${unit}`) }))}
            />
          )}
          <TextInput
            label={t("registry.pm.estimatedMinutes")}
            type="number"
            value={String(form.estimatedMinutes)}
            onChange={(event) => setForm((current) => ({ ...current, estimatedMinutes: Number(event.target.value) || 0 }))}
          />
          <SelectInput
            label="مجری (پرسنل نت)"
            value={form.responsiblePersonnelId ?? ""}
            onChange={(event) => {
              const person = personnel.find((item) => item.id === event.target.value);
              setForm((current) => ({
                ...current,
                responsiblePersonnelId: event.target.value,
                responsibleName: person ? person.fullName : current.responsiblePersonnelId ? "" : current.responsibleName,
              }));
            }}
            options={[
              {
                value: "",
                label: form.responsibleName && !form.responsiblePersonnelId ? `— ${form.responsibleName} —` : "— انتخاب نشده —",
              },
              ...personnel
                .filter((person) => person.active || person.id === form.responsiblePersonnelId)
                .map((person) => ({
                  value: person.id,
                  label: `${person.fullName}${person.personnelCode ? ` (${person.personnelCode})` : ""}`,
                })),
            ]}
          />
          <SelectInput
            label={t("registry.pm.active")}
            value={form.active ? "yes" : "no"}
            onChange={(event) => setForm((current) => ({ ...current, active: event.target.value === "yes" }))}
            options={[
              { value: "yes", label: t("registry.pm.active") },
              { value: "no", label: t("registry.pm.inactive") },
            ]}
          />
        </div>
        <TextArea
          label={t("registry.pm.description")}
          value={form.description ?? ""}
          onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
        />
        <TextArea
          label={t("registry.pm.checklist")}
          hint="هر خط یک مورد بازدید — در فرم اجرا برای هر خط «انجام شد / انجام نشد» زده می‌شود."
          rows={8}
          value={form.checklistText}
          onChange={(event) => setForm((current) => ({ ...current, checklistText: event.target.value }))}
        />
      </Modal>

      {toast && <Toast message={toast} onClose={() => setToast("")} />}
    </div>
  );
}
