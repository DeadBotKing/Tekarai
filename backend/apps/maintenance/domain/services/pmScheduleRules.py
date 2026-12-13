"""PM plan scheduling rules (زمان‌بندی برنامه‌های PM).

Two calendar modes:

* ``interval``    — the classic rule: the next PM is due a fixed number of days
  (day/week/month = 1/7/30 days) after the last execution, so a late job moves
  every later date too.
* ``monthlyDate`` — a fixed Jalali day of the month: «هر ماه روز ۱۰». The
  schedule is anchored to the plan's start date, so doing a PM late (or early)
  does not move the next one. Months shorter than the anchor day (۳۱ in
  مهر..اسفند, ۳۰ in اسفند of an ordinary year) use their last day.

Both modes accept a ``startOn`` date: the first due date of a plan that has
never been executed. Without it a never-run plan has no date at all and can
only be listed as «بدون تاریخ».
"""

from __future__ import annotations

from datetime import date, timedelta

from apps.maintenance.domain.services.jalaliCalendar import (
    dateToJalali,
    jalaliMonthLength,
    jalaliToDate,
)

SCHEDULE_INTERVAL = "interval"
SCHEDULE_MONTHLY_DATE = "monthlyDate"
SCHEDULE_MODES = (SCHEDULE_INTERVAL, SCHEDULE_MONTHLY_DATE)

#: Safety cap for projection loops (a window of a few years at most).
MAX_OCCURRENCES = 400


def normaliseScheduleMode(raw: str | None) -> str:
    value = (raw or "").strip()
    return value if value in SCHEDULE_MODES else SCHEDULE_INTERVAL


def addJalaliMonths(value: date, months: int, anchorDay: int) -> date:
    """``value`` moved ``months`` Jalali months, landing on ``anchorDay``.

    The day is clamped to the target month's length (۳۱ → ۳۰ in مهر, ۲۹ in an
    ordinary اسفند).
    """
    jy, jm, _ = dateToJalali(value)
    index = (jy * 12 + (jm - 1)) + months
    ty, tm = divmod(index, 12)
    tm += 1
    day = max(1, min(int(anchorDay), jalaliMonthLength(ty, tm)))
    return jalaliToDate(ty, tm, day)


def anchorDayOf(startOn: date | None) -> int | None:
    return dateToJalali(startOn)[2] if startOn else None


def firstAnchorAfter(value: date, anchorDay: int) -> date:
    """Earliest date strictly after ``value`` that falls on the anchor day."""
    candidate = addJalaliMonths(value, 0, anchorDay)
    if candidate > value:
        return candidate
    return addJalaliMonths(value, 1, anchorDay)


def computeNextDue(
    *,
    scheduleMode: str,
    periodDays: int | None,
    frequencyEvery: int,
    startOn: date | None,
    lastExecutedOn: date | None,
    lastCycleDueOn: date | None,
) -> date | None:
    """The next due date of a calendar plan, or ``None`` when it has none.

    ``periodDays`` is ``None`` for meter/condition plans, which never get a
    calendar date from this function.
    """
    if periodDays is None:
        return None
    every = max(1, int(frequencyEvery or 1))
    if scheduleMode == SCHEDULE_MONTHLY_DATE:
        anchor = anchorDayOf(startOn) or anchorDayOf(lastCycleDueOn) or anchorDayOf(lastExecutedOn)
        if anchor is None:
            return None
        if lastCycleDueOn is not None:
            nextDay = addJalaliMonths(lastCycleDueOn, every, anchor)
        elif lastExecutedOn is not None:
            # Executed before the plan was switched to a fixed date (or by an
            # older version): continue from the first anchor day after it.
            nextDay = firstAnchorAfter(lastExecutedOn, anchor)
        else:
            return startOn
        # The start date is a "not before" bound: moving it forward postpones
        # the schedule without losing the history.
        return max(nextDay, startOn) if startOn else nextDay
    if lastExecutedOn is not None:
        return lastExecutedOn + timedelta(days=periodDays)
    return startOn


def coveredCycle(
    *, scheduleMode: str, dueOn: date | None, performedOn: date, frequencyEvery: int, anchorDay: int | None
) -> date | None:
    """For a fixed-date plan: the scheduled date an execution closes.

    Normally that is the due date. A job done so late that later cycles have
    already started closes the latest cycle that began on or before the
    execution day, so one late PM does not leave a chain of overdue months.
    """
    if scheduleMode != SCHEDULE_MONTHLY_DATE or dueOn is None or anchorDay is None:
        return dueOn
    every = max(1, int(frequencyEvery or 1))
    covered = dueOn
    for _ in range(MAX_OCCURRENCES):
        following = addJalaliMonths(covered, every, anchorDay)
        if following > performedOn:
            break
        covered = following
    return covered


def projectOccurrences(
    *,
    firstDue: date,
    scheduleMode: str,
    periodDays: int,
    frequencyEvery: int,
    anchorDay: int | None,
    windowStart: date,
    windowEnd: date,
) -> list[date]:
    """``firstDue`` and the following scheduled dates up to ``windowEnd``,
    keeping those that fall inside ``[windowStart, windowEnd]``."""
    result: list[date] = []
    current = firstDue
    every = max(1, int(frequencyEvery or 1))
    for _ in range(MAX_OCCURRENCES):
        if current > windowEnd:
            break
        if current >= windowStart:
            result.append(current)
        if scheduleMode == SCHEDULE_MONTHLY_DATE and anchorDay:
            current = addJalaliMonths(current, every, anchorDay)
        elif periodDays > 0:
            current = current + timedelta(days=periodDays)
        else:
            break
    return result
