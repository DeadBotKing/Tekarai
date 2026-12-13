import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { EquipmentCodeBuilder } from "../features/maintenance/EquipmentCodeBuilder";
import {
  DEFAULT_DEVICE_TYPES,
  DEFAULT_UNITS,
  composeEquipmentCode,
  createDemoEquipmentCodingService,
  digitsOnly,
  lettersOnly,
  padTwo,
  parseEquipmentCode,
  type EquipmentCodingCatalogue,
} from "../features/maintenance/equipmentCodingService";

describe("equipment code helpers", () => {
  it("composes ساختمان-واحد-خط-شناسه-شمارنده with dashes", () => {
    expect(
      composeEquipmentCode({ building: "1", unit: "VI", line: "1", deviceType: "FILL", counter: "3" }),
    ).toBe("1-VI-01-FILL-03");
    expect(
      composeEquipmentCode({ building: "", unit: "VI", line: "1", deviceType: "FILL", counter: "3" }),
    ).toBe("");
  });

  it("parses only well-formed tags", () => {
    expect(parseEquipmentCode("2-sa-12-prss-07")).toEqual({
      building: "2",
      unit: "SA",
      line: "12",
      deviceType: "PRSS",
      counter: "07",
    });
    expect(parseEquipmentCode("PUMP-01")).toBeNull();
    expect(parseEquipmentCode("1VI01FILL01")).toBeNull();
  });

  it("accepts Persian digits and strips non-Latin letters", () => {
    expect(digitsOnly("۱۲", 2)).toBe("12");
    expect(padTwo("۷")).toBe("07");
    expect(padTwo("0")).toBe("");
    expect(lettersOnly("fi-ll9x", 4)).toBe("FILL");
  });

  it("ships the plant coding sheet", () => {
    const units = Object.fromEntries(DEFAULT_UNITS);
    expect(units.SO).toBe("سافت ژل");
    expect(units.SA).toBe("جامدات");
    expect(units.DR).toBe("قطره خوراکی");
    expect(units.WT).toBe("آب‌سازی");
    const types = DEFAULT_DEVICE_TYPES.map(([code]) => code);
    expect(new Set(types).size).toBe(types.length);
    expect(types).toEqual(expect.arrayContaining(["HSMX", "SHRI", "SCRC", "CAPP", "LABE"]));
  });

  it("demo service suggests the lowest free counter", async () => {
    const service = createDemoEquipmentCodingService(() => ["1-VI-01-FILL-01", "1-VI-01-FILL-03"]);
    const result = await service.suggest({ building: "1", unit: "VI", line: "01", deviceType: "FILL" });
    expect(result.code).toBe("1-VI-01-FILL-02");
    expect(result.usedCounters).toEqual(["01", "03"]);
  });
});

describe("EquipmentCodeBuilder", () => {
  const catalogue: EquipmentCodingCatalogue = {
    template: "B-UU-LL-TTTT-NN",
    enforced: true,
    units: [{ id: "u1", segment: "unit", code: "VI", name: "ویال", groupName: "", sortOrder: 0 }],
    deviceTypes: [
      { id: "t1", segment: "deviceType", code: "FILL", name: "فیلینگ", groupName: "", sortOrder: 0 },
    ],
  };

  it("builds the tag and fills the counter from the server", async () => {
    const suggest = vi.fn().mockResolvedValue({
      prefix: "1-VI-01-FILL-",
      counter: "02",
      code: "1-VI-01-FILL-02",
      usedCounters: ["01"],
    });
    const service = { ...createDemoEquipmentCodingService(() => []), suggest };
    const onChange = vi.fn();
    render(
      <MemoryRouter>
        <EquipmentCodeBuilder service={service} catalogue={catalogue} value="" onChange={onChange} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("ساختمان"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("واحد"), { target: { value: "VI" } });
    fireEvent.change(screen.getByLabelText("خط"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("شناسه دستگاه"), { target: { value: "FILL" } });

    await waitFor(() => expect(suggest).toHaveBeenCalled());
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith(
        "1-VI-01-FILL-02",
        expect.objectContaining({
          unit: expect.objectContaining({ code: "VI" }),
          deviceType: expect.objectContaining({ code: "FILL" }),
        }),
      ),
    );
    expect(screen.getByText("1-VI-01-FILL-02")).toBeInTheDocument();
  });

  it("falls back to a free-text code before the standard is adopted", () => {
    const service = createDemoEquipmentCodingService(() => []);
    render(
      <MemoryRouter>
        <EquipmentCodeBuilder
          service={service}
          catalogue={{ ...catalogue, enforced: false, units: [], deviceTypes: [] }}
          value=""
          onChange={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText(/کد تجهیز/)).toBeInTheDocument();
    expect(screen.queryByLabelText("واحد")).toBeNull();
  });
});
