"""Monthly accounting periods (締め日) and Japanese business days — server side.

**This is a port of `frontend/src/lib/period.ts` + `frontend/src/lib/holidays.ts`.**
The two MUST agree: the schedule's month view groups weeks into months on the
front end, and the parent-task roll-up (`effort_rollup`) groups the same weeks
on the server. If they disagree, a parent's 未割当 is computed over a different
set of weeks than the month cell the user typed into, and the number the user
entered silently doesn't land. Both sides are tested against the same fixed
vectors (`tests/test_periods.py` ⇔ `frontend/src/lib/period.test.ts`). Change
one, change the other.

Model: 「月末の N 稼働日前締め」. The period labelled (year, month) ends on the
close date = N business days before that month's last calendar day, and starts
the day after the previous month's close. N = 0 ⇒ plain calendar months.
A week belongs to the period that contains its week_start (same as the month
view's `buildMonthCols`).
"""
from __future__ import annotations

import calendar
from datetime import date, timedelta
from functools import lru_cache
from typing import Iterable


def _nth_monday(year: int, month: int, n: int) -> date:
    d = date(year, month, 1)
    offset = (7 - d.weekday()) % 7  # days until first Monday (weekday: 0=Mon)
    return d + timedelta(days=offset + (n - 1) * 7)


def _equinox_day(year: int, spring: bool) -> int:
    base = 20.8431 if spring else 23.2488
    return int(base + 0.242194 * (year - 1980) - ((year - 1980) // 4))


@lru_cache(maxsize=64)
def jp_holidays(year: int) -> frozenset[date]:
    """National holidays of `year` (same rules as holidays.ts)."""
    base = [
        date(year, 1, 1),
        _nth_monday(year, 1, 2),
        date(year, 2, 11),
        date(year, 2, 23),
        date(year, 3, _equinox_day(year, True)),
        date(year, 4, 29),
        date(year, 5, 3),
        date(year, 5, 4),
        date(year, 5, 5),
        _nth_monday(year, 7, 3),
        date(year, 8, 11),
        _nth_monday(year, 9, 3),
        date(year, 9, _equinox_day(year, False)),
        _nth_monday(year, 10, 2),
        date(year, 11, 3),
        date(year, 11, 23),
    ]
    out = set(base)
    # 振替休日: a holiday on Sunday pushes a substitute to the next non-holiday day.
    for d in base:
        if d.weekday() == 6:
            sub = d
            while True:
                sub = sub + timedelta(days=1)
                if sub not in out:
                    break
            out.add(sub)
    # 国民の休日: a non-Sunday day flanked by holidays on both sides.
    for d in base:
        between = d + timedelta(days=1)
        if (
            between.weekday() != 6
            and d in out
            and (between + timedelta(days=1)) in out
            and between not in out
        ):
            out.add(between)
    return frozenset(out)


def is_business_day(d: date, extra_holidays: Iterable[str] | None = None) -> bool:
    if d.weekday() >= 5:
        return False
    if d in jp_holidays(d.year):
        return False
    if extra_holidays:
        iso = d.isoformat()
        if any(h == iso for h in extra_holidays):
            return False
    return True


def _business_days_before(d: date, n: int, holidays: list[str]) -> date:
    out = d
    remaining = n
    while remaining > 0:
        out = out - timedelta(days=1)
        if is_business_day(out, holidays):
            remaining -= 1
    return out


class Closing:
    """Org closing settings (`org.settings["closing"]`)."""

    def __init__(self, offset_business_days: int = 0, holidays: list[str] | None = None):
        self.offset = max(0, int(offset_business_days or 0))
        self.holidays = list(holidays or [])

    @classmethod
    def from_settings(cls, settings: dict | None) -> "Closing":
        c = (settings or {}).get("closing") or {}
        try:
            off = int(c.get("offset_business_days") or 0)
        except (TypeError, ValueError):
            off = 0
        hol = c.get("holidays") or []
        return cls(off, [str(h) for h in hol if isinstance(h, str)])

    def close_date(self, year: int, month: int) -> date:
        last = date(year, month, calendar.monthrange(year, month)[1])
        return _business_days_before(last, self.offset, self.holidays)

    def bounds(self, year: int, month: int) -> tuple[date, date]:
        end = self.close_date(year, month)
        py, pm = (year - 1, 12) if month == 1 else (year, month - 1)
        return self.close_date(py, pm) + timedelta(days=1), end

    def period_of(self, d: date) -> tuple[int, int]:
        """(year, month) of the period containing `d`."""
        if self.offset <= 0:
            return d.year, d.month
        y, m = d.year, d.month
        for yy, mm in ((y, m), (y + 1, 1) if m == 12 else (y, m + 1)):
            s, e = self.bounds(yy, mm)
            if s <= d <= e:
                return yy, mm
        return y, m


def week_business_days(week_start: date, holidays: Iterable[str] | None = None) -> int:
    """Business days in the 7-day week starting at `week_start`."""
    hol = list(holidays or [])
    return sum(1 for i in range(7) if is_business_day(week_start + timedelta(days=i), hol))
