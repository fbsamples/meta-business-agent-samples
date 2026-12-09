# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""history/daily.csv: one row per business day, rewritten in place when a day is re-run."""

from __future__ import annotations

import csv
from pathlib import Path

from .metrics import HISTORY_FIELDS


def _num(v: str):
    if v in ("", "None", None):
        return None
    try:
        f = float(v)
        return int(f) if f.is_integer() and "." not in v else f
    except ValueError:
        return v


def read(path: str | Path) -> list[dict]:
    p = Path(path)
    if not p.exists():
        return []
    with p.open() as f:
        return [
            {k: (_num(v) if k != "date" else v) for k, v in row.items()}
            for row in csv.DictReader(f)
        ]


def upsert(path: str | Path, row: dict) -> list[dict]:
    rows = [r for r in read(path) if r["date"] != row["date"]] + [row]
    rows.sort(key=lambda r: r["date"])
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=HISTORY_FIELDS, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow(
                {k: ("" if r.get(k) is None else r.get(k)) for k in HISTORY_FIELDS}
            )
    return rows
