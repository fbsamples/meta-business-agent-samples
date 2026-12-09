# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Pull one business day from the APIs into a sanitised bundle (data/<date>/day.json)."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
from datetime import date, datetime, timezone
from pathlib import Path

from .api import ApiError, InsightsClient
from .config import Profile, Settings
from .customers import Customer, day_window_ms, TextRules
from .outcomes import Rules, sanitise_turn


def customer_label(cid: str) -> str:
    if "." in cid:
        cc, digits = cid.split(".", 1)
        return f"{cc}.…{digits[-4:]}"
    return f"…{cid[-4:]}"


_SALT: bytes | None = None
# A bad payload from one endpoint or one customer is recorded in the bundle's errors, never fatal.
RECOVERABLE = (ApiError, ValueError, TypeError, AttributeError, KeyError)


def set_hash_salt(data_dir: Path) -> None:
    """Customer keys are an HMAC of the ID with a per-installation secret, so a saved bundle cannot be
    reversed by hashing every phone number. The secret comes from MBA_HASH_SALT, else from
    <data_dir>/.hash_salt (created once, mode 0600). Keep it: changing it re-keys every customer."""
    global _SALT
    env = os.environ.get("MBA_HASH_SALT")
    if env:
        _SALT = env.encode()
        return
    path = Path(data_dir) / ".hash_salt"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_hex(32))
    _SALT = path.read_text().strip().encode()


def customer_hash(cid: str) -> str:
    global _SALT
    if _SALT is None:
        # Library use without set_hash_salt(): MBA_HASH_SALT if set, else a random secret for
        # this process only (keys are still irreversible, but differ between runs). The CLI
        # always calls set_hash_salt() so saved history keeps stable keys.
        env = os.environ.get("MBA_HASH_SALT")
        _SALT = env.encode() if env else secrets.token_bytes(32)
    return hmac.new(_SALT, cid.encode(), hashlib.sha256).hexdigest()[:16]


def _safe(errors: list, what: str, fn, default):
    try:
        return fn()
    except RECOVERABLE as e:
        errors.append(
            {
                "endpoint": what,
                "status": getattr(e, "status", None),
                "error": str(e)[:300],
            }
        )
        return default


def collect_day(
    client: InsightsClient,
    settings: Settings,
    profile: Profile,
    day: date,
    customers: dict[str, Customer],
    source: str,
    summaries: int = 0,
    show_ids: bool = False,
    log=print,
) -> dict:
    start_requests = client.requests_made
    rules = Rules(profile)
    text_rules = TextRules(profile.eligibility, profile.intents)
    errors: list[dict] = []
    d = day.isoformat()
    lo, hi = day_window_ms(day, settings.tz)

    log(f"[{d}] conversation, tool-call and agent-event insights")
    conv = _safe(
        errors, "insights/conversations", lambda: client.conversation_insights(d, d), {}
    )
    tools = _safe(
        errors, "insights/tool_calls", lambda: client.tool_call_insights(d, d), []
    )
    events = _safe(
        errors,
        "insights/agent_events",
        lambda: client.agent_event_insights(d, d),
        {"rows": []},
    )
    top = _safe(
        errors, "agent_config/insights/top", lambda: client.top_insights(10), []
    )
    usage = []
    if settings.billable_account_id:
        usage = _safe(
            errors,
            "business_agent_insights",
            lambda: client.usage(
                settings.billable_account_id, lo // 1000, (hi + 1) // 1000, "DAY"
            ),
            [],
        )

    log(f"[{d}] turns for {len(customers)} customers")
    turns, people, not_found = [], [], 0
    for i, (cid, c) in enumerate(customers.items(), 1):
        if i % 50 == 0:
            log(f"[{d}]   {i}/{len(customers)} customers, {len(turns)} turns so far")
        key = customer_hash(cid)
        try:
            raw = list(client.conversation_turns(cid, lo, hi))
        except ApiError as e:
            # The API answers 404 ("No conversation found between this business and the
            # given phone number") for a customer with no conversation in range.
            if e.status == 404 or (e.status == 400 and "not found" in str(e).lower()):
                not_found += 1
                raw = []
            else:
                errors.append(
                    {
                        "endpoint": "insights/conversations/turns",
                        "status": e.status,
                        "error": str(e),
                    }
                )
                raw = []
        except (ValueError, TypeError, AttributeError, KeyError) as e:
            errors.append(
                {
                    "endpoint": "insights/conversations/turns",
                    "status": None,
                    "error": f"bad payload: {e}"[:300],
                }
            )
            raw = []
        conv_ids = []
        for t in raw:
            ts = t.get("timestamp")
            if ts is not None and not lo <= int(ts) <= hi:
                continue
            s = sanitise_turn(t, rules)
            s["customer"] = key
            turns.append(s)
            if s["conversation_id"] not in conv_ids:
                conv_ids.append(s["conversation_id"])
        eligible, reason = text_rules.eligibility(c.messages)
        people.append(
            {
                "customer": key,
                "label": cid if show_ids else customer_label(cid),
                "messages": len(c.messages),
                "eligible": eligible,
                "reason": reason,
                "intent": text_rules.intent(c.messages),
                "conversations": conv_ids,
            }
        )

    turns.sort(key=lambda t: (t["conversation_id"] or "", t["timestamp"] or 0))
    summary_text = {}
    if summaries:
        summary_text = _pick_summaries(client, turns, summaries, lo, hi, errors, log, d)

    return {
        "date": d,
        "timezone": settings.timezone,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "profile": profile.name,
        "source": source,
        "customers_in_input": len(customers),
        "customers_not_found": not_found,
        "api": {
            "conversations": conv,
            "tool_calls": tools,
            "agent_events": events,
            "top_insights": top,
            "usage": usage,
        },
        "customers": people,
        "turns": turns,
        "summaries": summary_text,
        "errors": errors,
        "requests_made": client.requests_made - start_requests,
    }


def _pick_summaries(client, turns, n, lo, hi, errors, log, d) -> dict:
    """Summaries for the conversations most worth a human read: failed actions first."""
    from .outcomes import classify_conversation

    by_conv: dict[str, list] = {}
    for t in turns:
        by_conv.setdefault(t["conversation_id"], []).append(t)
    scored = []
    for cid, ts in by_conv.items():
        c = classify_conversation(ts)
        score = (
            (2 if c["unresolved_failure"] else 0)
            + (1 if not c["replied"] else 0)
            + (1 if c["contact"] else 0)
        )
        if score:
            scored.append((score, cid))
    scored.sort(reverse=True)
    out = {}
    log(f"[{d}] summaries for {min(n, len(scored))} conversations")
    for _, cid in scored[:n]:
        text = _safe(
            errors,
            "conversation_history/summary",
            lambda: client.conversation_summary(cid, lo, hi),
            None,
        )
        if text:
            out[cid] = text
    return out


def save_bundle(bundle: dict, data_dir: str | Path) -> Path:
    p = Path(data_dir) / bundle["date"]
    p.mkdir(parents=True, exist_ok=True)
    f = p / "day.json"
    f.write_text(json.dumps(bundle, indent=1, ensure_ascii=False))
    return f


def load_bundle(data_dir: str | Path, d: str) -> dict | None:
    f = Path(data_dir) / d / "day.json"
    return json.loads(f.read_text()) if f.exists() else None
