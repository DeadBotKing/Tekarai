"""Equipment coding standard — pure rules, no Django.

Every machine carries one structured tag::

    ساختمان - واحد - خط - شناسه دستگاه - شمارنده
       1    -  VI  - 01 -     FILL      -    01

* **building** — one digit (``0``–``9``)
* **unit**     — two letters from the tenant's unit catalogue (``VI`` = ویال)
* **line**     — two digits (``01``–``99``) inside the unit
* **deviceType** — four letters from the tenant's device-type catalogue
* **counter**  — two digits (``01``–``99``) numbering machines that share
  the first four parts

The two lettered parts are open catalogues kept per tenant (a plant adds its
own units and device types at runtime); the numeric parts are free numbers.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

SEGMENT_UNIT = "unit"
SEGMENT_DEVICE_TYPE = "deviceType"
SEGMENTS = (SEGMENT_UNIT, SEGMENT_DEVICE_TYPE)

SEPARATOR = "-"
SEGMENT_LENGTHS = {SEGMENT_UNIT: 2, SEGMENT_DEVICE_TYPE: 4}
_SEGMENT_PATTERNS = {
    SEGMENT_UNIT: re.compile(r"^[A-Z]{2}$"),
    SEGMENT_DEVICE_TYPE: re.compile(r"^[A-Z]{4}$"),
}

#: Human-readable template, echoed by the API so every client shows the same.
CODE_TEMPLATE = "B-UU-LL-TTTT-NN"
CODE_PATTERN = re.compile(
    r"^(?P<building>[0-9])-(?P<unit>[A-Z]{2})-(?P<line>[0-9]{2})-"
    r"(?P<deviceType>[A-Z]{4})-(?P<counter>[0-9]{2})$"
)
MAX_COUNTER = 99


class EquipmentCodeError(ValueError):
    """A code, or one of its parts, does not follow the coding standard."""

    def __init__(self, message: str, field: str = "code") -> None:
        super().__init__(message)
        self.field = field


@dataclass(frozen=True)
class EquipmentCodeParts:
    building: str
    unit: str
    line: str
    deviceType: str
    counter: str

    @property
    def prefix(self) -> str:
        """Everything before the counter, separator included."""
        return SEPARATOR.join((self.building, self.unit, self.line, self.deviceType)) + SEPARATOR

    def render(self) -> str:
        return self.prefix + self.counter


def normaliseSegmentCode(segment: str, raw: str, field: str = "code") -> str:
    """Upper-case and validate one catalogue code (``vi`` → ``VI``)."""
    if segment not in SEGMENTS:
        raise EquipmentCodeError(f"Unknown coding segment «{segment}».", field="segment")
    code = (raw or "").strip().upper()
    if not _SEGMENT_PATTERNS[segment].match(code):
        length = SEGMENT_LENGTHS[segment]
        raise EquipmentCodeError(
            f"Code must be exactly {length} Latin letters (A-Z).", field=field
        )
    return code


def normaliseBuilding(raw: object) -> str:
    text = str(raw if raw is not None else "").strip()
    if not re.fullmatch(r"[0-9]", text):
        raise EquipmentCodeError("Building must be a single digit (0-9).", field="building")
    return text


def normaliseTwoDigit(raw: object, field: str, label: str) -> str:
    """``1`` / ``01`` / `` 7 `` → ``01`` / ``01`` / ``07``; 1..99 only."""
    text = str(raw if raw is not None else "").strip()
    if not text.isdigit():
        raise EquipmentCodeError(f"{label} must be a number between 01 and 99.", field=field)
    value = int(text)
    if not 1 <= value <= MAX_COUNTER:
        raise EquipmentCodeError(f"{label} must be a number between 01 and 99.", field=field)
    return f"{value:02d}"


def buildParts(
    building: object, unit: object, line: object, deviceType: object, counter: object = 1
) -> EquipmentCodeParts:
    return EquipmentCodeParts(
        building=normaliseBuilding(building),
        unit=normaliseSegmentCode(SEGMENT_UNIT, str(unit or ""), field=SEGMENT_UNIT),
        line=normaliseTwoDigit(line, "line", "Line"),
        deviceType=normaliseSegmentCode(
            SEGMENT_DEVICE_TYPE, str(deviceType or ""), field=SEGMENT_DEVICE_TYPE
        ),
        counter=normaliseTwoDigit(counter, "counter", "Counter"),
    )


def parseEquipmentCode(raw: str) -> EquipmentCodeParts | None:
    """Split a full tag; ``None`` when it does not follow the standard."""
    match = CODE_PATTERN.match((raw or "").strip().upper())
    if match is None:
        return None
    return EquipmentCodeParts(**match.groupdict())


def nextCounter(existingCodes: list[str], prefix: str) -> int | None:
    """Lowest free counter for ``prefix``; ``None`` once 01..99 are all taken.

    The *lowest gap* is used rather than ``max + 1`` so a retired-and-deleted
    machine's number is reused instead of the series drifting towards 99.
    """
    taken = usedCounters(existingCodes, prefix)
    for value in range(1, MAX_COUNTER + 1):
        if value not in taken:
            return value
    return None


def usedCounters(existingCodes: list[str], prefix: str) -> set[int]:
    taken: set[int] = set()
    for code in existingCodes:
        parts = parseEquipmentCode(code)
        if parts is not None and parts.prefix == prefix:
            taken.add(int(parts.counter))
    return taken


# =====================================================================================
# Default catalogue — the plant's coding sheet (برگه کدگذاری)
# =====================================================================================
#: (code, name) — واحدها
DEFAULT_UNITS: tuple[tuple[str, str], ...] = (
    ("VI", "ویال"),
    ("AM", "آمپول"),
    ("SA", "جامدات"),
    ("SO", "سافت ژل"),
    ("ED", "قطره چشمی"),
    ("SY", "شربت"),
    ("BF", "BFS"),
    ("AC", "آنتی‌کنسر"),
    ("DR", "قطره خوراکی"),
    ("FD", "فریزدرایر"),
    ("WT", "آب‌سازی"),
    ("UT", "موتورخانه"),
    ("HV", "هواساز"),
    ("EL", "برق"),
    ("LA", "آزمایشگاه"),
    ("WA", "انبار"),
    ("BU", "ساختمانی"),
    ("BX", "بوتاکس"),
    ("SU", "سوسپانسیون خوراکی"),
)

GROUP_GENERAL = "عمومی / تزریقی"
GROUP_SOLIDS = "جامدات"

#: (code, name, group) — شناسه دستگاه. CAPP and LABE are deliberately single
#: entries: the capping and labelling machines of every unit are one device
#: type and differ only by model, which the nameplate records.
DEFAULT_DEVICE_TYPES: tuple[tuple[str, str, str], ...] = (
    ("AUTO", "اتوکلاو", GROUP_GENERAL),
    ("WASH", "واشینگ", GROUP_GENERAL),
    ("STTU", "تونل استریل", GROUP_GENERAL),
    ("FILL", "فیلینگ", GROUP_GENERAL),
    ("CAPP", "کپینگ / درب‌بند", GROUP_GENERAL),
    ("LABE", "لیبلینگ / لیبل‌زن", GROUP_GENERAL),
    ("INSP", "کنترل چشمی", GROUP_GENERAL),
    ("VESS", "تانک", GROUP_GENERAL),
    ("PRSS", "پرس قرص", GROUP_SOLIDS),
    ("HSMX", "HSM", GROUP_SOLIDS),
    ("FBDR", "FBD", GROUP_SOLIDS),
    ("MILL", "آسیاب", GROUP_SOLIDS),
    ("SIFT", "الک", GROUP_SOLIDS),
    ("BLND", "بلندر", GROUP_SOLIDS),
    ("FCAP", "کپسول‌پرکن", GROUP_SOLIDS),
    ("UNSC", "سورتر قوطی", GROUP_SOLIDS),
    ("TCNT", "قرص‌شمار", GROUP_SOLIDS),
    ("SEAL", "سیل القایی", GROUP_SOLIDS),
    ("SHRI", "نک‌بندر", GROUP_SOLIDS),
    ("BLIS", "بلیستر", GROUP_SOLIDS),
    ("CART", "کارتونینگ", GROUP_SOLIDS),
    ("SCRC", "کد اصالت", GROUP_SOLIDS),
    ("FOLD", "بروشورتاکن", GROUP_SOLIDS),
    ("DBLI", "دی‌بلیستر", GROUP_SOLIDS),
    ("DDUS", "دی‌داستر", GROUP_SOLIDS),
    ("DUSC", "داست کالکتور", GROUP_SOLIDS),
    ("POLI", "پولیشر", GROUP_SOLIDS),
    ("AFIL", "انتقال پودر", GROUP_SOLIDS),
    ("BALA", "ترازو", GROUP_SOLIDS),
)


def defaultCatalogue() -> list[dict]:
    """Flat seed rows: ``{segment, code, name, groupName, sortOrder}``."""
    rows: list[dict] = []
    for index, (code, name) in enumerate(DEFAULT_UNITS):
        rows.append(
            {"segment": SEGMENT_UNIT, "code": code, "name": name, "groupName": "", "sortOrder": index}
        )
    for index, (code, name, group) in enumerate(DEFAULT_DEVICE_TYPES):
        rows.append(
            {
                "segment": SEGMENT_DEVICE_TYPE,
                "code": code,
                "name": name,
                "groupName": group,
                "sortOrder": index,
            }
        )
    return rows
