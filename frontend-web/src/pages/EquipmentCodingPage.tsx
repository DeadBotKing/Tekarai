import { useCallback, useEffect, useMemo, useState } from "react";
import { useApiClient } from "../core/api/apiContext";
import { PERMISSIONS, usePermissions } from "../core/permissions/permissionContext";
import { runtimeConfig } from "../app/configuration/runtimeConfig";
import { demoRegistryDevices } from "../features/maintenance/registryDemoData";
import {
  CODE_EXAMPLE,
  SEGMENT_LABEL,
  SEGMENT_LENGTH,
  createDemoEquipmentCodingService,
  createEquipmentCodingService,
  lettersOnly,
  type CodeSegment,
  type CodeSegmentKind,
  type EquipmentCodingCatalogue,
} from "../features/maintenance/equipmentCodingService";
import { DataTable, type DataTableColumn } from "../shared/components/DataTable";
import { ConfirmDialog, Modal, Toast } from "../shared/components/overlays";
import {
  Button,
  Card,
  CardHeader,
  PermissionGuard,
  SectionHeader,
  TextInput,
} from "../shared/components/primitives";

const FORMAT_PARTS = [
  { code: "1", label: "ساختمان", hint: "۱ رقم" },
  { code: "VI", label: "واحد", hint: "۲ حرف" },
  { code: "01", label: "خط", hint: "۲ رقم" },
  { code: "FILL", label: "شناسه دستگاه", hint: "۴ حرف" },
  { code: "01", label: "شمارنده دستگاه", hint: "۲ رقم" },
];

interface SegmentDraft {
  id: string;
  segment: CodeSegmentKind;
  code: string;
  name: string;
  groupName: string;
}

const emptyDraft = (segment: CodeSegmentKind): SegmentDraft => ({
  id: "",
  segment,
  code: "",
  name: "",
  groupName: "",
});

/**
 * کدگذاری تجهیزات — the plant's equipment-tag standard and its two
 * catalogues (units, device types). Every new machine registered from the
 * equipment list is coded from these lists.
 */
export function EquipmentCodingPage(): JSX.Element {
  const api = useApiClient();
  const { has } = usePermissions();
  const canManage = has(PERMISSIONS.maintenanceDeviceManage);
  const service = useMemo(
    () =>
      runtimeConfig.demoMode
        ? createDemoEquipmentCodingService(() => demoRegistryDevices.map((device) => device.code))
        : createEquipmentCodingService(api),
    [api],
  );

  const [catalogue, setCatalogue] = useState<EquipmentCodingCatalogue | null>(null);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [newUnit, setNewUnit] = useState<SegmentDraft>(emptyDraft("unit"));
  const [newType, setNewType] = useState<SegmentDraft>(emptyDraft("deviceType"));
  const [editing, setEditing] = useState<SegmentDraft | null>(null);
  const [deleting, setDeleting] = useState<CodeSegment | null>(null);

  const fail = (error: unknown, fallback: string): void =>
    setToast({ message: error instanceof Error ? error.message : fallback, tone: "error" });

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setCatalogue(await service.getCatalogue());
    } catch (error) {
      fail(error, "بارگذاری کدگذاری انجام نشد.");
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const seed = async (): Promise<void> => {
    setBusy(true);
    try {
      const { added } = await service.seedDefaults();
      setToast({
        message: added ? `${added} کد از برگه کدگذاری اضافه شد.` : "همه کدهای برگه از قبل وجود دارند.",
        tone: "success",
      });
      await refresh();
    } catch (error) {
      fail(error, "بارگذاری کدهای پیش‌فرض انجام نشد.");
    } finally {
      setBusy(false);
    }
  };

  const create = async (draft: SegmentDraft, reset: () => void): Promise<void> => {
    if (draft.code.length !== SEGMENT_LENGTH[draft.segment] || !draft.name.trim()) {
      setToast({
        message: `کد ${SEGMENT_LABEL[draft.segment]} باید ${SEGMENT_LENGTH[draft.segment]} حرف لاتین باشد و نام هم الزامی است.`,
        tone: "error",
      });
      return;
    }
    setBusy(true);
    try {
      await service.createSegment(draft);
      reset();
      setToast({ message: `«${draft.code}» اضافه شد.`, tone: "success" });
      await refresh();
    } catch (error) {
      fail(error, "ثبت انجام نشد.");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (): Promise<void> => {
    if (!editing) return;
    setBusy(true);
    try {
      await service.updateSegment(editing.id, editing);
      setEditing(null);
      setToast({ message: "ذخیره شد.", tone: "success" });
      await refresh();
    } catch (error) {
      fail(error, "ذخیره انجام نشد.");
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleting) return;
    const target = deleting;
    setDeleting(null);
    try {
      await service.deleteSegment(target.id);
      setToast({ message: `«${target.code}» حذف شد.`, tone: "success" });
      await refresh();
    } catch (error) {
      fail(error, "حذف انجام نشد.");
    }
  };

  const columns = (withGroup: boolean): DataTableColumn<CodeSegment>[] => [
    {
      key: "code",
      label: "کد",
      accessor: (row) => row.code,
      render: (row) => <span className="equipment-coding-code">{row.code}</span>,
      sortable: true,
      width: "90px",
    },
    { key: "name", label: "نام", accessor: (row) => row.name, sortable: true },
    ...(withGroup
      ? [{ key: "group", label: "گروه", accessor: (row: CodeSegment) => row.groupName, sortable: true }]
      : []),
    ...(canManage
      ? [
          {
            key: "actions",
            label: "",
            width: "96px",
            render: (row: CodeSegment) => (
              <div className="cmms-header-actions">
                <Button
                  variant="subtle"
                  size="sm"
                  icon="edit"
                  aria-label={`ویرایش ${row.code}`}
                  onClick={() => setEditing({ ...row })}
                />
                <Button
                  variant="subtle"
                  size="sm"
                  icon="xCircle"
                  aria-label={`حذف ${row.code}`}
                  onClick={() => setDeleting(row)}
                />
              </div>
            ),
          },
        ]
      : []),
  ];

  const addRow = (
    draft: SegmentDraft,
    setDraft: (next: SegmentDraft) => void,
    withGroup: boolean,
  ): JSX.Element => (
    <PermissionGuard permission={PERMISSIONS.maintenanceDeviceManage}>
      <div className={`equipment-coding-add ${withGroup ? "equipment-coding-add--with-group" : ""}`}>
        <TextInput
          label="کد"
          dir="ltr"
          placeholder={draft.segment === "unit" ? "VI" : "FILL"}
          maxLength={SEGMENT_LENGTH[draft.segment]}
          value={draft.code}
          onChange={(event) =>
            setDraft({ ...draft, code: lettersOnly(event.target.value, SEGMENT_LENGTH[draft.segment]) })
          }
        />
        <TextInput
          label="نام"
          placeholder={draft.segment === "unit" ? "ویال" : "فیلینگ"}
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
        {withGroup && (
          <TextInput
            label="گروه"
            placeholder="جامدات"
            value={draft.groupName}
            onChange={(event) => setDraft({ ...draft, groupName: event.target.value })}
          />
        )}
        <Button
          variant="primary"
          icon="plus"
          loading={busy}
          onClick={() => void create(draft, () => setDraft(emptyDraft(draft.segment)))}
        >
          افزودن
        </Button>
      </div>
    </PermissionGuard>
  );

  const units = catalogue?.units ?? [];
  const deviceTypes = catalogue?.deviceTypes ?? [];
  const empty = !loading && catalogue !== null && !catalogue.enforced;

  return (
    <div className="page">
      <SectionHeader
        eyebrow="تجهیزات و تعمیرات"
        title="کدگذاری تجهیزات"
        subtitle="استاندارد کد ماشین‌آلات: هر دستگاه جدید با همین ساختار و فهرست‌ها کدگذاری می‌شود."
        actions={
          canManage && (
            <Button variant="secondary" icon="download" loading={busy} onClick={() => void seed()}>
              بارگذاری کدهای برگه کدگذاری
            </Button>
          )
        }
      />

      <Card>
        <CardHeader
          title="ساختار کد"
          subtitle={`اجزا با خط تیره از هم جدا می‌شوند — نمونه: \u2066${CODE_EXAMPLE}\u2069`}
          icon="hash"
        />
        <div className="equipment-coding-format">
          {FORMAT_PARTS.map((part, index) => (
            <div key={part.label} style={{ display: "contents" }}>
              {index > 0 && <span className="equipment-coding-format__sep">-</span>}
              <div className="equipment-coding-format__part">
                <code>{part.code}</code>
                <span>{part.label}</span>
                <small>{part.hint}</small>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {empty && (
        <Card>
          <div className="state">
            <h3>کدگذاری هنوز تعریف نشده است</h3>
            <p>
              تا وقتی فهرست واحدها و شناسه‌ها خالی است، کد دستگاه‌ها آزاد وارد می‌شود. با
              بارگذاری برگه کدگذاری، ۱۹ واحد و ۲۹ شناسه دستگاه اضافه و کدگذاری اجباری می‌شود.
            </p>
            {canManage && (
              <Button variant="primary" icon="download" loading={busy} onClick={() => void seed()}>
                بارگذاری کدهای برگه کدگذاری
              </Button>
            )}
          </div>
        </Card>
      )}

      <div className="equipment-coding-grid">
        <Card padding="none">
          <div style={{ padding: "16px 16px 0" }}>
            <CardHeader title={`واحدها (${units.length})`} subtitle="کد ۲ حرفی" icon="building" />
          </div>
          <DataTable
            columns={columns(false)}
            data={units}
            rowKey={(row) => row.id}
            loading={loading}
            pageSize={50}
            empty={{ title: "واحدی تعریف نشده است." }}
            exportName="tekarai-equipment-units"
          />
          {addRow(newUnit, setNewUnit, false)}
        </Card>

        <Card padding="none">
          <div style={{ padding: "16px 16px 0" }}>
            <CardHeader
              title={`شناسه دستگاه‌ها (${deviceTypes.length})`}
              subtitle="کد ۴ حرفی — دستگاه‌های هم‌نوع با مدل متفاوت یک شناسه دارند"
              icon="cpu"
            />
          </div>
          <DataTable
            columns={columns(true)}
            data={deviceTypes}
            rowKey={(row) => row.id}
            loading={loading}
            pageSize={50}
            empty={{ title: "شناسه دستگاهی تعریف نشده است." }}
            exportName="tekarai-equipment-device-types"
          />
          {addRow(newType, setNewType, true)}
        </Card>
      </div>

      <Modal
        open={editing !== null}
        title={editing ? `ویرایش ${SEGMENT_LABEL[editing.segment]}` : ""}
        description="کدی که روی دستگاهی ثبت شده قابل تغییر نیست؛ نام و گروه همیشه قابل ویرایش‌اند."
        onClose={() => setEditing(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              انصراف
            </Button>
            <Button variant="primary" icon="check" loading={busy} onClick={() => void saveEdit()}>
              ذخیره
            </Button>
          </>
        }
      >
        {editing && (
          <div className="form-grid form-grid--compact">
            <TextInput
              label="کد"
              dir="ltr"
              maxLength={SEGMENT_LENGTH[editing.segment]}
              value={editing.code}
              onChange={(event) =>
                setEditing({
                  ...editing,
                  code: lettersOnly(event.target.value, SEGMENT_LENGTH[editing.segment]),
                })
              }
            />
            <TextInput
              label="نام"
              value={editing.name}
              onChange={(event) => setEditing({ ...editing, name: event.target.value })}
            />
            {editing.segment === "deviceType" && (
              <TextInput
                label="گروه"
                value={editing.groupName}
                onChange={(event) => setEditing({ ...editing, groupName: event.target.value })}
              />
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleting !== null}
        title="حذف کد"
        description={
          deleting
            ? `«${deleting.code} — ${deleting.name}» حذف شود؟ اگر روی دستگاهی ثبت شده باشد حذف نمی‌شود.`
            : ""
        }
        onConfirm={() => void confirmDelete()}
        onClose={() => setDeleting(null)}
        danger
      />

      {toast && <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} />}
    </div>
  );
}
