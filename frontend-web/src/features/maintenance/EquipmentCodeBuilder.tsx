import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { SelectInput, TextInput } from "../../shared/components/primitives";
import {
  CODE_EXAMPLE,
  composeEquipmentCode,
  digitsOnly,
  padTwo,
  parseEquipmentCode,
  type CodeSegment,
  type EquipmentCodeParts,
  type EquipmentCodingCatalogue,
  type EquipmentCodingService,
} from "./equipmentCodingService";

export interface EquipmentCodeSelection {
  unit?: CodeSegment;
  deviceType?: CodeSegment;
}

interface EquipmentCodeBuilderProps {
  service: EquipmentCodingService;
  catalogue: EquipmentCodingCatalogue | null;
  value: string;
  onChange: (code: string, selection: EquipmentCodeSelection) => void;
  autoFocus?: boolean;
}

const EMPTY: EquipmentCodeParts = { building: "", unit: "", line: "", deviceType: "", counter: "" };

const segmentLabel = (row: CodeSegment): string => `${row.code} — ${row.name}`;

/**
 * Builds the tag ساختمان-واحد-خط-شناسه-شمارنده from five small controls and
 * asks the server for the next free counter as soon as the first four are
 * known. The counter stays editable; the server re-validates on save.
 *
 * Until the tenant adopts the standard (empty catalogue) it degrades to the
 * old free-text code field so nothing that worked before stops working.
 */
export function EquipmentCodeBuilder({
  service,
  catalogue,
  value,
  onChange,
  autoFocus,
}: EquipmentCodeBuilderProps): JSX.Element {
  const [parts, setParts] = useState<EquipmentCodeParts>(() => parseEquipmentCode(value) ?? EMPTY);
  const [counterTouched, setCounterTouched] = useState(false);
  const [usedCounters, setUsedCounters] = useState<string[]>([]);
  const [suggestError, setSuggestError] = useState("");
  const [suggesting, setSuggesting] = useState(false);
  const lastEmitted = useRef(value);

  const units = catalogue?.units ?? [];
  const deviceTypes = catalogue?.deviceTypes ?? [];
  const enforced = Boolean(catalogue?.enforced);

  const selection = useMemo<EquipmentCodeSelection>(
    () => ({
      unit: units.find((row) => row.code === parts.unit),
      deviceType: deviceTypes.find((row) => row.code === parts.deviceType),
    }),
    [units, deviceTypes, parts.unit, parts.deviceType],
  );

  // Parent reset the form (value → "") or loaded a code: mirror it.
  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    setParts(parseEquipmentCode(value) ?? EMPTY);
    setCounterTouched(false);
    setUsedCounters([]);
    setSuggestError("");
  }, [value]);

  const code = composeEquipmentCode(parts);
  useEffect(() => {
    if (!enforced || code === lastEmitted.current) return;
    lastEmitted.current = code;
    onChange(code, selection);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- emit on code change only
  }, [code, enforced]);

  // Ask for the next free counter once building/unit/line/type are complete.
  const line = padTwo(parts.line);
  const ready =
    enforced &&
    /^[0-9]$/.test(parts.building) &&
    parts.unit.length === 2 &&
    Boolean(line) &&
    parts.deviceType.length === 4;
  useEffect(() => {
    if (!ready) {
      setUsedCounters([]);
      setSuggestError("");
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSuggesting(true);
      service
        .suggest(
          { building: parts.building, unit: parts.unit, line, deviceType: parts.deviceType },
          controller.signal,
        )
        .then((result) => {
          setUsedCounters(result.usedCounters);
          setSuggestError("");
          if (!counterTouched) setParts((current) => ({ ...current, counter: result.counter }));
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setSuggestError(error instanceof Error ? error.message : "پیشنهاد شمارنده انجام نشد.");
        })
        .finally(() => {
          if (!controller.signal.aborted) setSuggesting(false);
        });
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
    // counterTouched intentionally excluded: typing a counter must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, parts.building, parts.unit, line, parts.deviceType, service]);

  if (!enforced) {
    return (
      <TextInput
        label="کد تجهیز"
        required
        value={value}
        onChange={(event) => {
          lastEmitted.current = event.target.value;
          onChange(event.target.value, {});
        }}
        autoFocus={autoFocus}
        hint={
          catalogue
            ? "کدگذاری استاندارد هنوز تعریف نشده؛ از صفحه «کدگذاری تجهیزات» آن را فعال کنید."
            : undefined
        }
      />
    );
  }

  const set = (patch: Partial<EquipmentCodeParts>): void =>
    setParts((current) => ({ ...current, ...patch }));
  const counterTaken = Boolean(
    parts.counter && usedCounters.includes(padTwo(parts.counter)),
  );

  return (
    <fieldset className="equipment-code-builder">
      <legend className="field__label">
        کد تجهیز<span className="field__required">*</span>
      </legend>
      <div className="equipment-code-builder__parts">
        <TextInput
          label="ساختمان"
          inputMode="numeric"
          placeholder="1"
          maxLength={1}
          value={parts.building}
          onChange={(event) => set({ building: digitsOnly(event.target.value, 1) })}
          autoFocus={autoFocus}
          dir="ltr"
        />
        <SelectInput
          label="واحد"
          value={parts.unit}
          onChange={(event) => set({ unit: event.target.value })}
          options={[
            { value: "", label: "انتخاب واحد…" },
            ...units.map((row) => ({ value: row.code, label: segmentLabel(row) })),
          ]}
        />
        <TextInput
          label="خط"
          inputMode="numeric"
          placeholder="01"
          maxLength={2}
          value={parts.line}
          onChange={(event) => set({ line: digitsOnly(event.target.value, 2) })}
          onBlur={() => set({ line: padTwo(parts.line) })}
          dir="ltr"
        />
        <SelectInput
          label="شناسه دستگاه"
          value={parts.deviceType}
          onChange={(event) => set({ deviceType: event.target.value })}
          options={[
            { value: "", label: "انتخاب دستگاه…" },
            ...deviceTypes.map((row) => ({ value: row.code, label: segmentLabel(row) })),
          ]}
        />
        <TextInput
          label="شمارنده"
          inputMode="numeric"
          placeholder="01"
          maxLength={2}
          value={parts.counter}
          onChange={(event) => {
            setCounterTouched(true);
            set({ counter: digitsOnly(event.target.value, 2) });
          }}
          onBlur={() => set({ counter: padTwo(parts.counter) })}
          error={counterTaken ? "این شمارنده قبلاً استفاده شده است." : undefined}
          dir="ltr"
        />
      </div>
      <div className="equipment-code-builder__preview" aria-live="polite">
        <span>کد نهایی:</span>
        <code dir="ltr">{code || CODE_EXAMPLE}</code>
        {!code && <small>(نمونه)</small>}
        {suggesting && <small>در حال یافتن شمارنده آزاد…</small>}
        {!suggesting && usedCounters.length > 0 && (
          <small>شمارنده‌های استفاده‌شده: {usedCounters.join("، ")}</small>
        )}
      </div>
      {suggestError && <p className="field__message field__message--error">{suggestError}</p>}
      <p className="field__message">
        واحد یا شناسه‌ی مورد نظر در فهرست نیست؟{" "}
        <Link to="/app/maintenance/equipment-coding">کدگذاری تجهیزات</Link>
      </p>
    </fieldset>
  );
}
