"""標準稼働時間 = 年度ごとの式（使える名前は「稼働日」だけ）に、月度の稼働日を入れた値。

保存先は ``organizations.settings["std_hours"]``:
  {"fiscal_start_month": 4,
   "formulas": {"2026": "稼働日 × 8 + 10"},   # 年度ごと
   "days": {"2026-12": 20}}                    # 月度ごと（開始月を変えても残るよう年度の下に入れない）

式を読むのはサーバだけ（画面は結果を表示する）。前の年度の式は引き継がない
（毎年変わるので、黙って古い式で計算しない）。
"""
from __future__ import annotations

import ast
import math
import operator
import unicodedata
from datetime import date, timedelta
from typing import Any

from app.periods import Closing, is_business_day

SETTINGS_KEY = "std_hours"
DAYS_NAME = "稼働日"
DEFAULT_START_MONTH = 4
MAX_FORMULA = 200

_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}
_USABLE = "使えるのは 数字・＋ − × ÷・かっこ・「稼働日」だけです"


class FormulaError(ValueError):
    """式が読めない・計算できない。メッセージはそのまま画面に出す。"""


def evaluate(formula: str, days: float) -> float:
    text = unicodedata.normalize("NFKC", formula or "")
    text = text.replace("×", "*").replace("÷", "/").replace("−", "-").strip()
    if not text:
        raise FormulaError("式を入れてください")
    if len(text) > MAX_FORMULA:
        raise FormulaError("式が長すぎます")
    try:
        tree = ast.parse(text, mode="eval")
    except (SyntaxError, ValueError):
        raise FormulaError(_USABLE) from None

    def walk(node: ast.AST) -> float:
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return float(node.value)
        if isinstance(node, ast.Name) and node.id == DAYS_NAME:
            return float(days)
        if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](walk(node.left), walk(node.right))
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            v = walk(node.operand)
            return -v if isinstance(node.op, ast.USub) else v
        raise FormulaError(_USABLE)

    try:
        value = walk(tree.body)
    except ZeroDivisionError:
        raise FormulaError("0 で割っています") from None
    except (RecursionError, OverflowError):
        raise FormulaError("計算できません") from None
    if not math.isfinite(value) or value < 0:
        raise FormulaError("計算結果が 0 以上の数になりません")
    return round(value, 2)


def config(settings: dict | None) -> dict[str, Any]:
    raw = (settings or {}).get(SETTINGS_KEY) or {}
    start = raw.get("fiscal_start_month")
    if not (isinstance(start, int) and 1 <= start <= 12):
        start = DEFAULT_START_MONTH
    return {
        "fiscal_start_month": start,
        "formulas": dict(raw.get("formulas") or {}),
        "days": dict(raw.get("days") or {}),
    }


def fiscal_year(year: int, month: int, start: int) -> int:
    return year if month >= start else year - 1


def months_of(fy: int, start: int) -> list[tuple[int, int]]:
    return [
        (fy + (start - 1 + i) // 12, (start - 1 + i) % 12 + 1)
        for i in range(12)
    ]


def calendar_days(closing: Closing, year: int, month: int) -> int:
    """月度の期間の平日（祝日・会社の休日を除く）。入力の参考にする値。"""
    d, end = closing.bounds(year, month)
    count = 0
    while d <= end:
        count += is_business_day(d, closing.holidays)
        d += timedelta(days=1)
    return count


def for_period(settings: dict | None, year: int, month: int) -> dict[str, Any]:
    """1つの月度の標準稼働時間。出せないときは hours=None と理由。"""
    conf = config(settings)
    fy = fiscal_year(year, month, conf["fiscal_start_month"])
    formula = conf["formulas"].get(str(fy), "")
    days = conf["days"].get(f"{year:04d}-{month:02d}")
    out = {"hours": None, "days": days, "formula": formula, "fiscal_year": fy, "reason": ""}
    if not formula:
        out["reason"] = f"{fy}年度の式が未入力です"
    elif days is None:
        out["reason"] = "この月度の稼働日が未入力です"
    else:
        try:
            out["hours"] = evaluate(formula, days)
        except FormulaError as e:
            out["reason"] = f"式を計算できません：{e}"
    return out


def table(settings: dict | None, fy: int | None, today: date) -> dict[str, Any]:
    """設定画面の1年度分。"""
    conf = config(settings)
    closing = Closing.from_settings(settings)
    start = conf["fiscal_start_month"]
    if fy is None:
        fy = fiscal_year(*closing.period_of(today), start)
    formula = conf["formulas"].get(str(fy), "")
    error = ""
    if formula:
        try:
            evaluate(formula, 20)
        except FormulaError as e:
            error = str(e)
    months = []
    for y, m in months_of(fy, start):
        key = f"{y:04d}-{m:02d}"
        days = conf["days"].get(key)
        hours = None
        if formula and not error and days is not None:
            try:
                hours = evaluate(formula, days)
            except FormulaError as e:
                error = str(e)
        months.append(
            {"period": key, "days": days, "calendar_days": calendar_days(closing, y, m),
             "hours": hours}
        )
    return {"fiscal_start_month": start, "fiscal_year": fy, "formula": formula,
            "error": error, "months": months}


def merged(settings: dict | None, start: int, fy: int, formula: str,
           days: dict[str, float | None]) -> dict[str, Any]:
    """1年度分の入力を重ねた settings を返す（元は変えない）。"""
    conf = config(settings)
    conf["fiscal_start_month"] = start
    if formula.strip():
        conf["formulas"][str(fy)] = formula.strip()
    else:
        conf["formulas"].pop(str(fy), None)
    allowed = {f"{y:04d}-{m:02d}" for y, m in months_of(fy, start)}
    for key, value in days.items():
        if key not in allowed:
            continue
        if value is None:
            conf["days"].pop(key, None)
        else:
            conf["days"][key] = value
    return {**(settings or {}), SETTINGS_KEY: conf}
