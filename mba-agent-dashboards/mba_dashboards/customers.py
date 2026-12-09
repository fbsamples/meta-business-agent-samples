# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Who to look up for a day, and what they wrote.

The turns endpoint needs one consumer at a time (there is no endpoint that lists
conversations), so the business supplies the consumers. Two inputs work:

* A CSV or text file of consumer IDs (digits-only phone with country code, or a
  BSUID such as ``US.123456789``). Every ID is looked up for the day.
* An export of your WhatsApp webhook payloads (JSON Lines, one webhook body or one
  ``messages[]`` object per line). Consumers who wrote on the day are taken from
  it, and their message text enables the eligibility filter, the intent mix and
  the "wrote but never reached the agent" count.
"""

from __future__ import annotations

import csv
import json
import re
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ID_COLUMNS = (
    "customer_id",
    "bsuid",
    "user_id",
    "wa_id",
    "phone",
    "user_phone_number",
    "from",
)
BSUID_RE = re.compile(r"^[A-Z]{2}\.\d+$")


@dataclass
class Customer:
    id: str
    messages: list[tuple[int, str]] = field(default_factory=list)  # (epoch ms, text)


def normalise_id(raw: str) -> str | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    if BSUID_RE.match(raw):
        return raw
    digits = re.sub(r"\D", "", raw)
    return digits if len(digits) >= 8 else None


def day_window_ms(day: date, tz: ZoneInfo) -> tuple[int, int]:
    start = datetime.combine(day, time.min, tzinfo=tz)
    end = start + timedelta(days=1)
    return int(start.timestamp() * 1000), int(end.timestamp() * 1000) - 1


def _message_text(m: dict) -> str:
    t = m.get("type")
    if t == "text":
        return (m.get("text") or {}).get("body", "")
    if t == "button":
        return (m.get("button") or {}).get("text", "")
    if t == "interactive":
        i = m.get("interactive") or {}
        for k in ("button_reply", "list_reply", "nfm_reply"):
            if k in i:
                return i[k].get("title") or i[k].get("body") or ""
    if t == "location":
        return "user shared a location"
    if t in ("image", "video", "audio", "document", "sticker"):
        return (m.get(t) or {}).get("caption", "") or f"[{t}]"
    return ""


def _iter_messages(obj) -> list[dict]:
    """Accept a full webhook body, a value object, a list, or a bare message."""
    if isinstance(obj, list):
        return [m for o in obj for m in _iter_messages(o)]
    if not isinstance(obj, dict):
        return []
    if "entry" in obj:
        out = []
        for e in obj.get("entry") or []:
            for c in e.get("changes") or []:
                out.extend((c.get("value") or {}).get("messages") or [])
        return out
    if "messages" in obj:
        return obj.get("messages") or []
    if "from" in obj or "from_user_id" in obj:
        return [obj]
    return []


def load_customers(
    path: str | Path, day: date, tz: ZoneInfo
) -> tuple[dict[str, Customer], str]:
    """Return ({customer_id: Customer}, source) where source is 'ids' or 'webhooks'."""
    p = Path(path)
    text = p.read_text(encoding="utf-8-sig")
    first = text.lstrip()[:1]
    if p.suffix in (".jsonl", ".json", ".ndjson") or first in ("{", "["):
        return _from_webhooks(text, day, tz), "webhooks"
    return _from_ids(text, p.suffix), "ids"


def _from_ids(text: str, suffix: str) -> dict[str, Customer]:
    out: dict[str, Customer] = {}
    lines = text.splitlines()
    if suffix == ".csv" or ("," in (lines[0] if lines else "")):
        reader = csv.DictReader(lines)
        cols = [
            c
            for c in (reader.fieldnames or [])
            if c and c.strip().lower() in ID_COLUMNS
        ]
        if not cols:
            raise SystemExit(f"CSV needs one of these columns: {', '.join(ID_COLUMNS)}")
        col = cols[0]
        values = [row.get(col, "") for row in reader]
    else:
        values = lines
    for v in values:
        cid = normalise_id(v)
        if cid:
            out.setdefault(cid, Customer(cid))
    return out


def _from_webhooks(text: str, day: date, tz: ZoneInfo) -> dict[str, Customer]:
    lo, hi = day_window_ms(day, tz)
    out: dict[str, Customer] = {}
    stripped = text.strip()
    if stripped.startswith("["):
        objs = [json.loads(stripped)]
    else:
        objs = [json.loads(line) for line in text.splitlines() if line.strip()]
    for obj in objs:
        for m in _iter_messages(obj):
            try:
                ts = int(float(m.get("timestamp", 0))) * 1000
            except (TypeError, ValueError):
                continue
            if not lo <= ts <= hi:
                continue
            cid = normalise_id(m.get("from_user_id") or "") or normalise_id(
                m.get("from") or ""
            )
            if not cid:
                continue
            out.setdefault(cid, Customer(cid)).messages.append((ts, _message_text(m)))
    for c in out.values():
        c.messages.sort()
    return out


# --------------------------------------------------------------------- rules
class TextRules:
    def __init__(self, eligibility: dict, intents: list[dict]):
        self.not_eligible = {
            k: re.compile(v, re.I | re.S)
            for k, v in eligibility.items()
            if not k.startswith("_")
        }
        self.intents = [
            (i["label"], re.compile(i["pattern"], re.I | re.S)) for i in intents
        ]

    def message_reason(self, text: str) -> str | None:
        """Why a single message is not a real request, or None if it may be one."""
        t = (text or "").strip()
        if not t:
            return "empty"
        for reason, rx in self.not_eligible.items():
            if reason == "auto_reply" and rx.search(t):
                return reason
            if reason != "auto_reply" and rx.match(t):
                return reason
        return None

    def eligibility(self, messages: list[tuple[int, str]]) -> tuple[bool | None, str]:
        """(eligible, reason). None when there is no text to judge."""
        if not messages:
            return None, "no text"
        reasons: list[str] = []
        for _, text in messages:
            reason = self.message_reason(text)
            if reason is None:
                return True, "real request"
            reasons.append(reason)
        top = max(set(reasons), key=reasons.count)
        return False, top

    def intent(self, messages: list[tuple[int, str]]) -> str:
        for _, t in messages:
            if self.message_reason(t) is not None:
                continue
            for label, rx in self.intents:
                if rx.search(t):
                    return label
            return "Other / unclear"
        return "Not a real request" if messages else "Unknown (no text)"
