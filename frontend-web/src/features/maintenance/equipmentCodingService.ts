import { ApiClient } from "../../core/api/apiClient";
import { apiEndpoints } from "../../core/api/endpoints";

/**
 * Equipment coding standard (کدگذاری تجهیزات).
 *
 *   ساختمان - واحد - خط - شناسه دستگاه - شمارنده
 *      1    -  VI  - 01 -     FILL      -    01
 *
 * Units (2 letters) and device types (4 letters) are tenant catalogues kept
 * on the server; building (1 digit), line (01-99) and counter (01-99) are
 * free numbers. The server is the authority — the helpers here only shape
 * input so the form can show the tag while it is being typed.
 */

export type CodeSegmentKind = "unit" | "deviceType";

export interface CodeSegment {
  id: string;
  segment: CodeSegmentKind;
  code: string;
  name: string;
  groupName: string;
  sortOrder: number;
}

export interface EquipmentCodingCatalogue {
  template: string;
  enforced: boolean;
  units: CodeSegment[];
  deviceTypes: CodeSegment[];
}

export interface EquipmentCodeSuggestion {
  prefix: string;
  counter: string;
  code: string;
  usedCounters: string[];
}

export interface EquipmentCodeParts {
  building: string;
  unit: string;
  line: string;
  deviceType: string;
  counter: string;
}

export interface SaveSegmentInput {
  segment: CodeSegmentKind;
  code: string;
  name: string;
  groupName?: string;
}

export interface EquipmentCodingService {
  getCatalogue: (signal?: AbortSignal) => Promise<EquipmentCodingCatalogue>;
  suggest: (
    parts: Omit<EquipmentCodeParts, "counter">,
    signal?: AbortSignal,
  ) => Promise<EquipmentCodeSuggestion>;
  createSegment: (input: SaveSegmentInput) => Promise<CodeSegment>;
  updateSegment: (id: string, input: SaveSegmentInput) => Promise<CodeSegment>;
  deleteSegment: (id: string) => Promise<void>;
  seedDefaults: () => Promise<{ added: number }>;
}

export const SEGMENT_LENGTH: Record<CodeSegmentKind, number> = { unit: 2, deviceType: 4 };
export const SEGMENT_LABEL: Record<CodeSegmentKind, string> = {
  unit: "واحد",
  deviceType: "شناسه دستگاه",
};
export const CODE_EXAMPLE = "1-VI-01-FILL-01";

const CODE_PATTERN =
  /^(?<building>[0-9])-(?<unit>[A-Z]{2})-(?<line>[0-9]{2})-(?<deviceType>[A-Z]{4})-(?<counter>[0-9]{2})$/;

/** Keep only Latin letters, upper-cased, cut to `length`. */
export const lettersOnly = (raw: string, length: number): string =>
  raw.toUpperCase().replace(/[^A-Z]/g, "").slice(0, length);

/** Persian/Arabic digits → ASCII, then keep digits only, cut to `length`. */
export const digitsOnly = (raw: string, length: number): string =>
  raw
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[^0-9]/g, "")
    .slice(0, length);

/** `"1"` → `"01"`; empty stays empty; 0 is not a valid line/counter. */
export const padTwo = (raw: string): string => {
  const digits = digitsOnly(raw, 2);
  if (!digits) return "";
  const value = Number(digits);
  return value >= 1 && value <= 99 ? String(value).padStart(2, "0") : "";
};

export const parseEquipmentCode = (raw: string): EquipmentCodeParts | null => {
  const match = CODE_PATTERN.exec(raw.trim().toUpperCase());
  return match?.groups ? (match.groups as unknown as EquipmentCodeParts) : null;
};

/** The full tag, or `""` while any part is missing or malformed. */
export const composeEquipmentCode = (parts: EquipmentCodeParts): string => {
  const line = padTwo(parts.line);
  const counter = padTwo(parts.counter);
  if (
    !/^[0-9]$/.test(parts.building) ||
    parts.unit.length !== 2 ||
    !line ||
    parts.deviceType.length !== 4 ||
    !counter
  ) {
    return "";
  }
  return [parts.building, parts.unit, line, parts.deviceType, counter].join("-");
};

// =============================================================================
// HTTP implementation
// =============================================================================
interface CatalogueDto {
  template: string;
  enforced: boolean;
  units: CodeSegment[];
  deviceTypes: CodeSegment[];
}

export const createEquipmentCodingService = (api: ApiClient): EquipmentCodingService => ({
  getCatalogue: async (signal) => {
    const dto = await api.get<CatalogueDto>(apiEndpoints.maintenance.equipmentCoding, { signal });
    return {
      template: dto.template,
      enforced: Boolean(dto.enforced),
      units: dto.units ?? [],
      deviceTypes: dto.deviceTypes ?? [],
    };
  },
  suggest: (parts, signal) =>
    api.get<EquipmentCodeSuggestion>(apiEndpoints.maintenance.equipmentCodeSuggest, {
      query: {
        building: parts.building,
        unit: parts.unit,
        line: parts.line,
        deviceType: parts.deviceType,
      },
      signal,
      retry: 0,
    }),
  createSegment: (input) =>
    api.post<CodeSegment>(
      apiEndpoints.maintenance.equipmentCodeSegments,
      { ...input, groupName: input.groupName ?? "" },
      { retry: 0 },
    ),
  updateSegment: (id, input) =>
    api.patch<CodeSegment>(
      apiEndpoints.maintenance.equipmentCodeSegment(id),
      { ...input, groupName: input.groupName ?? "" },
      { retry: 0 },
    ),
  deleteSegment: async (id) => {
    await api.delete<unknown>(apiEndpoints.maintenance.equipmentCodeSegment(id), { retry: 0 });
  },
  seedDefaults: () =>
    api.post<{ added: number }>(apiEndpoints.maintenance.equipmentCodingSeed, {}, { retry: 0 }),
});

// =============================================================================
// Demo (offline) implementation — same rules, kept in localStorage
// =============================================================================
const GENERAL = "عمومی / تزریقی";
const SOLIDS = "جامدات";

export const DEFAULT_UNITS: [string, string][] = [
  ["VI", "ویال"],
  ["AM", "آمپول"],
  ["SA", "جامدات"],
  ["SO", "سافت ژل"],
  ["ED", "قطره چشمی"],
  ["SY", "شربت"],
  ["BF", "BFS"],
  ["AC", "آنتی‌کنسر"],
  ["DR", "قطره خوراکی"],
  ["FD", "فریزدرایر"],
  ["WT", "آب‌سازی"],
  ["UT", "موتورخانه"],
  ["HV", "هواساز"],
  ["EL", "برق"],
  ["LA", "آزمایشگاه"],
  ["WA", "انبار"],
  ["BU", "ساختمانی"],
  ["BX", "بوتاکس"],
  ["SU", "سوسپانسیون خوراکی"],
];

export const DEFAULT_DEVICE_TYPES: [string, string, string][] = [
  ["AUTO", "اتوکلاو", GENERAL],
  ["WASH", "واشینگ", GENERAL],
  ["STTU", "تونل استریل", GENERAL],
  ["FILL", "فیلینگ", GENERAL],
  ["CAPP", "کپینگ / درب‌بند", GENERAL],
  ["LABE", "لیبلینگ / لیبل‌زن", GENERAL],
  ["INSP", "کنترل چشمی", GENERAL],
  ["VESS", "تانک", GENERAL],
  ["PRSS", "پرس قرص", SOLIDS],
  ["HSMX", "HSM", SOLIDS],
  ["FBDR", "FBD", SOLIDS],
  ["MILL", "آسیاب", SOLIDS],
  ["SIFT", "الک", SOLIDS],
  ["BLND", "بلندر", SOLIDS],
  ["FCAP", "کپسول‌پرکن", SOLIDS],
  ["UNSC", "سورتر قوطی", SOLIDS],
  ["TCNT", "قرص‌شمار", SOLIDS],
  ["SEAL", "سیل القایی", SOLIDS],
  ["SHRI", "نک‌بندر", SOLIDS],
  ["BLIS", "بلیستر", SOLIDS],
  ["CART", "کارتونینگ", SOLIDS],
  ["SCRC", "کد اصالت", SOLIDS],
  ["FOLD", "بروشورتاکن", SOLIDS],
  ["DBLI", "دی‌بلیستر", SOLIDS],
  ["DDUS", "دی‌داستر", SOLIDS],
  ["DUSC", "داست کالکتور", SOLIDS],
  ["POLI", "پولیشر", SOLIDS],
  ["AFIL", "انتقال پودر", SOLIDS],
  ["BALA", "ترازو", SOLIDS],
];

const DEMO_KEY = "tekarai.demo.equipmentCoding.v1";

const defaultSegments = (): CodeSegment[] => [
  ...DEFAULT_UNITS.map(([code, name], index) => ({
    id: `unit-${code}`,
    segment: "unit" as const,
    code,
    name,
    groupName: "",
    sortOrder: index,
  })),
  ...DEFAULT_DEVICE_TYPES.map(([code, name, groupName], index) => ({
    id: `type-${code}`,
    segment: "deviceType" as const,
    code,
    name,
    groupName,
    sortOrder: index,
  })),
];

const readDemo = (): CodeSegment[] => {
  try {
    const raw = globalThis.localStorage?.getItem(DEMO_KEY);
    if (raw) return JSON.parse(raw) as CodeSegment[];
  } catch {
    /* fall through to defaults */
  }
  return defaultSegments();
};

const writeDemo = (rows: CodeSegment[]): void => {
  try {
    globalThis.localStorage?.setItem(DEMO_KEY, JSON.stringify(rows));
  } catch {
    /* storage full / disabled: keep working in memory for this session */
  }
};

const validateSegment = (rows: CodeSegment[], input: SaveSegmentInput, id = ""): string => {
  const length = SEGMENT_LENGTH[input.segment];
  const code = lettersOnly(input.code, 8);
  if (code.length !== length || input.code.trim().length !== length) {
    throw new Error(`کد ${SEGMENT_LABEL[input.segment]} باید دقیقاً ${length} حرف لاتین باشد.`);
  }
  if (!input.name.trim()) throw new Error("نام الزامی است.");
  const clash = rows.find((row) => row.segment === input.segment && row.code === code && row.id !== id);
  if (clash) throw new Error(`کد «${code}» قبلاً برای «${clash.name}» تعریف شده است.`);
  return code;
};

export const createDemoEquipmentCodingService = (
  existingCodes: () => string[],
): EquipmentCodingService => ({
  getCatalogue: async () => {
    const rows = readDemo();
    return {
      template: "B-UU-LL-TTTT-NN",
      enforced: rows.length > 0,
      units: rows.filter((row) => row.segment === "unit"),
      deviceTypes: rows.filter((row) => row.segment === "deviceType"),
    };
  },
  suggest: async (parts) => {
    const prefix = `${parts.building}-${parts.unit}-${padTwo(parts.line)}-${parts.deviceType}-`;
    const used = new Set(
      existingCodes()
        .map((code) => parseEquipmentCode(code))
        .filter((found): found is EquipmentCodeParts => found !== null)
        .filter((found) => `${found.building}-${found.unit}-${found.line}-${found.deviceType}-` === prefix)
        .map((found) => Number(found.counter)),
    );
    let counter = 1;
    while (used.has(counter) && counter <= 99) counter += 1;
    if (counter > 99) throw new Error("هر ۹۹ شمارنده این ترکیب استفاده شده است.");
    const text = String(counter).padStart(2, "0");
    return {
      prefix,
      counter: text,
      code: prefix + text,
      usedCounters: [...used].sort((a, b) => a - b).map((value) => String(value).padStart(2, "0")),
    };
  },
  createSegment: async (input) => {
    const rows = readDemo();
    const code = validateSegment(rows, input);
    const created: CodeSegment = {
      id: `${input.segment}-${code}-${Date.now()}`,
      segment: input.segment,
      code,
      name: input.name.trim(),
      groupName: input.groupName?.trim() ?? "",
      sortOrder: rows.filter((row) => row.segment === input.segment).length,
    };
    writeDemo([...rows, created]);
    return created;
  },
  updateSegment: async (id, input) => {
    const rows = readDemo();
    const code = validateSegment(rows, input, id);
    let saved: CodeSegment | undefined;
    writeDemo(
      rows.map((row) => {
        if (row.id !== id) return row;
        saved = { ...row, code, name: input.name.trim(), groupName: input.groupName?.trim() ?? "" };
        return saved;
      }),
    );
    if (!saved) throw new Error("مورد کدگذاری پیدا نشد.");
    return saved;
  },
  deleteSegment: async (id) => {
    writeDemo(readDemo().filter((row) => row.id !== id));
  },
  seedDefaults: async () => {
    const rows = readDemo();
    const have = new Set(rows.map((row) => `${row.segment}:${row.code}`));
    const missing = defaultSegments().filter((row) => !have.has(`${row.segment}:${row.code}`));
    writeDemo([...rows, ...missing]);
    return { added: missing.length };
  },
});
