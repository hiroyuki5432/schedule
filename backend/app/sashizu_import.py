"""指図の一覧を Excel から読む。書き込みはしない（反映は画面で確かめた内容を別に送る）。

見出しから列を推測するのは初期値だけで、画面で選び直せる。読めない行・判定できない値は
黙って落とさず、行番号と理由を返す。
"""
from __future__ import annotations

import re
from typing import Any

from fastapi import HTTPException, status

from app.xlsx_import import auto_header_row, cell_text, pick_worksheet, workbook_from_bytes

MAX_ITEMS = 500
MAX_ROWS = 5000
MAX_BYTES = 10 * 1024 * 1024
MAX_VALUE = 200

_TRUE = {"○", "〇", "◯", "●", "レ", "✓", "✔", "1", "true", "yes", "無効"}
_FALSE = {"", "×", "✕", "0", "false", "no", "有効", "-", "－", "ー"}


def _bad(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_400_BAD_REQUEST, detail=detail)


def _text(cell: Any) -> str:
    value = getattr(cell, "value", None)
    # 「000123」のように表示形式で 0 を足しているコードは、見た目どおりに読む。
    fmt = getattr(cell, "number_format", "") or ""
    if (isinstance(value, (int, float)) and not isinstance(value, bool)
            and value == int(value) and re.fullmatch(r"0{2,}", fmt)):
        return str(int(value)).zfill(len(fmt))
    return " ".join(cell_text(value).split())


def _guess_header_row(grid: list[list[str]]) -> int:
    for i, row in enumerate(grid[:10], start=1):
        if any("指図" in v for v in row) and sum(1 for v in row if v) >= 2:
            return i
    return auto_header_row([tuple(r) for r in grid])


def _guess_columns(headers: list[str]) -> tuple[int, int, int]:
    """(指図, 名称, 無効) の列番号（1始まり。分からなければ 0）。"""

    def first(match, taken=()):
        return next(
            (i for i, h in enumerate(headers, start=1) if i not in taken and h and match(h)), 0
        )

    code = first(lambda h: "指図" in h and "名" not in h) or first(
        lambda h: h in ("番号", "コード", "ID", "No", "No.")
    )
    name = first(lambda h: any(k in h for k in ("名称", "名", "テキスト", "件名")), (code,))
    invalid = first(lambda h: "無効" in h, (code, name))
    return code, name, invalid


def read(data: bytes, existing: list[dict], *, sheet_name: str = "", header_row: int = 0,
         code_column: int = -1, name_column: int = -1, invalid_column: int = -1) -> dict[str, Any]:
    """プレビュー。列番号の -1 は「推測する」、0 は「使わない」。"""
    if len(data) > MAX_BYTES:
        raise _bad("ファイルが大きすぎます（10MB まで）")
    wb = workbook_from_bytes(data)
    ws = pick_worksheet(wb, sheet_name)
    grid: list[list[str]] = []
    for row in ws.iter_rows():
        grid.append([_text(c) for c in row])
        if len(grid) >= MAX_ROWS:
            break
    truncated = len(grid) >= MAX_ROWS
    if not (0 < header_row <= len(grid)):
        header_row = _guess_header_row(grid) if grid else 1
    width = max((len(r) for r in grid), default=0)
    headers = list(grid[header_row - 1]) if grid else []
    headers += [""] * (width - len(headers))
    guessed = _guess_columns(headers)
    code_column, name_column, invalid_column = (
        g if chosen < 0 else chosen if chosen <= width else 0
        for chosen, g in zip((code_column, name_column, invalid_column), guessed)
    )

    old = {str(o.get("value")): o for o in existing if isinstance(o, dict) and o.get("value")}
    found: dict[str, dict[str, Any]] = {}
    conflicts: set[str] = set()
    skipped: list[dict[str, Any]] = []
    if truncated:
        skipped.append({"row": MAX_ROWS, "reason": f"{MAX_ROWS} 行より下は読んでいません"})

    def at(row: list[str], column: int) -> str:
        return row[column - 1] if 0 < column <= len(row) else ""

    for number, row in enumerate(grid[header_row:], start=header_row + 1):
        if not code_column:
            break
        code, name, mark = at(row, code_column), at(row, name_column), at(row, invalid_column)
        if not code:
            if name or mark:
                skipped.append({"row": number, "reason": "指図が空です"})
            continue
        if len(code) > MAX_VALUE or len(name) > MAX_VALUE:
            skipped.append({"row": number, "reason": f"{MAX_VALUE} 文字を超えています"})
            continue
        if code.startswith("#"):
            skipped.append({"row": number, "reason": f"指図がエラー値です（{code}）"})
            continue
        before = old.get(code)
        label = name or ((before or {}).get("label") or "")
        invalid = bool((before or {}).get("invalid"))
        if invalid_column:
            key = mark.lower()
            if key in _TRUE:
                invalid = True
            elif key in _FALSE:
                invalid = False
            else:
                skipped.append({
                    "row": number,
                    "reason": f"{code}: 無効工数の欄「{mark}」は判定できないので、印は変えません",
                })
        item = {"value": code, "label": label, "invalid": invalid, "row": number}
        prev = found.get(code)
        if prev is None:
            found[code] = item
        elif (prev["label"], prev["invalid"]) != (label, invalid):
            conflicts.add(code)
            skipped.append({
                "row": number,
                "reason": f"{code} が {prev['row']} 行目と違う内容で重複しているので、取り込みません",
            })
    for code in conflicts:
        found.pop(code, None)
    if len(found) > MAX_ITEMS:
        raise _bad(
            f"指図が {len(found)} 種類あります（{MAX_ITEMS} 種類まで）。指図の列の選び方を確かめてください"
        )

    items = []
    for code, item in found.items():
        before = old.get(code)
        old_label = (before or {}).get("label") or ""
        old_invalid = bool((before or {}).get("invalid"))
        if before is None:
            state = "new"
        elif (item["label"], item["invalid"]) != (old_label, old_invalid):
            state = "update"
        else:
            state = "same"
        items.append({
            "value": code, "label": item["label"], "invalid": item["invalid"],
            "status": state, "old_label": old_label, "old_invalid": old_invalid,
        })
    return {
        "sheets": wb.sheetnames,
        "sheet_name": ws.title,
        "header_row": header_row,
        "headers": headers,
        "code_column": code_column,
        "name_column": name_column,
        "invalid_column": invalid_column,
        "items": items,
        "not_in_file": [c for c in old if c not in found] if code_column else [],
        "skipped": skipped,
    }
