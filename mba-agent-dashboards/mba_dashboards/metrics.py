# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Turn a day bundle into the operational and outcome metrics."""

from __future__ import annotations

import statistics
from collections import Counter, defaultdict
from typing import TypedDict

from .config import Profile
from .outcomes import (
    classify_conversation,
    DEFAULT_LABELS,
    FAILED,
    resolution_bucket,
    RESOLUTION_ORDER,
    RESOLVED_IN_CHAT,
)


class _OutcomeRow(TypedDict):
    key: str
    label: str
    conversations: int
    rate: float | None
    events: int


def pct(n, d):
    return None if not d else n / d


def quantile(values, q):
    if not values:
        return None
    v = sorted(values)
    idx = min(len(v) - 1, max(0, round(q * (len(v) - 1))))
    return v[idx]


def flag(value, watch, act, higher_is_worse=True):
    if value is None:
        return None
    if not higher_is_worse:
        value, watch, act = -value, -watch, -act
    if value >= act:
        return "act"
    if value >= watch:
        return "watch"
    return "ok"


# ------------------------------------------------------------------ operational
def tool_key(name: str | None) -> str:
    """Turn steps and Tool Call Insights spell connector tools differently
    (integration_<asset>_<connector>__create_return vs <asset>_<connector>__create_return);
    both end in the registered tool name after the last '__'."""
    return (name or "").split("__")[-1]


def operational(bundle: dict, profile: Profile) -> dict:
    th = profile.thresholds
    api = bundle["api"]
    conv = api.get("conversations") or {}
    threads = conv.get("ai_threads")
    turns = bundle["turns"]
    cust_turns = [t for t in turns if not t.get("agent_event")]
    # A conversation with no agent step was not answered by the agent (for example a reply to a
    # marketing message routed to another app). It is reported apart, never as analysed.
    stepped = {t["conversation_id"] for t in turns if t["steps"]}
    conv_ids = stepped
    not_reached = {t["conversation_id"] for t in turns} - stepped

    lat = [t["e2e_latency_ms"] for t in cust_turns if t.get("e2e_latency_ms")]
    model_ms, tool_ms, llm_n, tool_n = [], [], [], []
    for t in cust_turns:
        llm = [s for s in t["steps"] if s["type"] == "LLM_CALL"]
        tc = [s for s in t["steps"] if s["type"] == "TOOL_CALL"]
        model_ms.append(sum(s.get("latency_ms") or 0 for s in llm))
        tool_ms.append(sum(s.get("latency_ms") or 0 for s in tc))
        llm_n.append(len(llm))
        tool_n.append(len(tc))

    # tools: API roll-up joined with what the turns show
    per_tool = defaultdict(lambda: {"calls": 0, "verdicts": Counter(), "lat": []})
    failures = []
    for t in turns:
        for s in t["steps"]:
            if s["type"] != "TOOL_CALL":
                continue
            pt = per_tool[tool_key(s["tool_name"])]
            pt["calls"] += 1
            pt["verdicts"][s["verdict"]] += 1
            pt["kind"] = s.get("kind")
            if s.get("latency_ms"):
                pt["lat"].append(s["latency_ms"])
            if s["verdict"] in FAILED or s["verdict"] == "dropped":
                failures.append(
                    {
                        "conversation_id": t["conversation_id"],
                        "timestamp": t["timestamp"],
                        "tool": s["tool_name"],
                        "verdict": s["verdict"],
                        "detail": s.get("detail", ""),
                    }
                )
    api_tools: dict[str, dict] = {}
    for r in api.get("tool_calls") or []:
        k = tool_key(r.get("tool_name"))
        if (
            k in api_tools
        ):  # same tool name on two connectors: add volumes, keep the busier row's rates
            a = api_tools[k]
            busier = (
                r if (r.get("thread_count") or 0) > (a.get("thread_count") or 0) else a
            )
            api_tools[k] = {
                **busier,
                "thread_count": (a.get("thread_count") or 0)
                + (r.get("thread_count") or 0),
            }
        else:
            api_tools[k] = r
    tool_rows = []
    for name in sorted(
        set(api_tools) | set(per_tool),
        key=lambda n: (
            -(api_tools.get(n, {}).get("thread_count") or per_tool[n]["calls"]),
            n,
        ),
    ):
        a = api_tools.get(name, {})
        p = per_tool.get(name, {"calls": 0, "verdicts": Counter(), "lat": []})
        v = p["verdicts"]
        judged = sum(v.values()) - v.get("benign", 0)
        bad = sum(v.get(k, 0) for k in ("fail", "timeout", "blocked", "dropped"))
        in_body = v.get("fail", 0) + v.get("dropped", 0)
        err = a.get("error_rate")
        lat_ms = a.get("avg_latency_ms") or (
            statistics.mean(p["lat"]) if p["lat"] else None
        )
        real_err = pct(bad, judged)
        row = {
            "tool": name,
            "kind": p.get("kind") or "",
            "conversations_api": a.get("thread_count"),
            "calls_seen": p["calls"],
            "avg_latency_ms": lat_ms,
            "api_success_rate": a.get("success_rate"),
            "api_error_rate": err,
            "api_timeout_rate": a.get("timeout_rate"),
            "real_error_rate": real_err,
            "errors_inside_success": in_body,
            "booked": v.get("booked", 0),
            "benign": v.get("benign", 0),
            "blocked": v.get("blocked", 0),
        }
        worst = max(x for x in (err or 0, real_err or 0))
        flags = [
            flag(
                worst, th.get("tool_error_watch", 0.05), th.get("tool_error_act", 0.15)
            ),
            flag(
                lat_ms,
                th.get("tool_latency_watch_ms", 3000),
                th.get("tool_latency_act_ms", 8000),
            ),
        ]
        row["flag"] = (
            "act" if "act" in flags else ("watch" if "watch" in flags else "ok")
        )
        tool_rows.append(row)

    all_calls = sum(r["calls_seen"] for r in tool_rows if r["kind"] != "internal")
    all_bad = sum(
        per_tool[r["tool"]]["verdicts"].get(k, 0)
        for r in tool_rows
        if r["kind"] != "internal"
        for k in ("fail", "timeout", "blocked", "dropped")
    )
    all_benign = sum(r["benign"] for r in tool_rows if r["kind"] != "internal")

    slow = sorted(cust_turns, key=lambda t: -(t.get("e2e_latency_ms") or 0))[:10]
    slow_rows = [
        {
            "conversation_id": t["conversation_id"],
            "timestamp": t["timestamp"],
            "e2e_latency_ms": t.get("e2e_latency_ms"),
            "llm_calls": sum(1 for s in t["steps"] if s["type"] == "LLM_CALL"),
            "tools": ", ".join(
                s["tool_name"] for s in t["steps"] if s["type"] == "TOOL_CALL"
            )
            or "-",
        }
        for t in slow
        if t.get("e2e_latency_ms")
    ]

    usage = api.get("usage") or []
    cost = sum(u.get("cost") or 0 for u in usage) if usage else None
    msgs = sum(u.get("billable_messages") or 0 for u in usage) if usage else None
    toks = sum(u.get("billable_tokens") or 0 for u in usage) if usage else None

    people = bundle["customers"]
    wrote = (
        [p for p in people if p["messages"]] if bundle["source"] == "webhooks" else []
    )
    reached = [p for p in wrote if p["conversations"]]

    p90 = quantile(lat, 0.9)
    return {
        "threads": threads,
        "handoffs_now": conv.get("ai_handoffs"),
        "customers_wrote": len(wrote) if wrote else None,
        "customers_reached": len(reached) if wrote else None,
        "reach_rate": pct(len(reached), len(wrote)) if wrote else None,
        "conversations_analysed": len(conv_ids),
        "conversations_not_reached": len(not_reached),
        "coverage": pct(len(conv_ids), threads),
        "customer_turns": len(cust_turns),
        "event_turns": len(turns) - len(cust_turns),
        "turns_per_conversation": pct(len(cust_turns), len(conv_ids)),
        "reply_p50_ms": quantile(lat, 0.5),
        "reply_p90_ms": p90,
        "reply_p99_ms": quantile(lat, 0.99),
        "reply_p90_flag": flag(
            p90, th.get("reply_p90_watch_ms", 15000), th.get("reply_p90_act_ms", 25000)
        ),
        "over_10s": pct(sum(1 for x in lat if x > 10000), len(lat)),
        "over_20s": pct(sum(1 for x in lat if x > 20000), len(lat)),
        "model_ms_median": statistics.median(model_ms) if model_ms else None,
        "tool_ms_median": statistics.median(tool_ms) if tool_ms else None,
        "llm_calls_per_turn": statistics.mean(llm_n) if llm_n else None,
        "tool_calls_per_turn": statistics.mean(tool_n) if tool_n else None,
        "tool_calls": all_calls,
        "tool_error_rate": pct(all_bad, all_calls - all_benign),
        "tools": tool_rows,
        "failures": sorted(failures, key=lambda f: f["timestamp"] or 0),
        "slowest_turns": slow_rows,
        "agent_events": (api.get("agent_events") or {}).get("rows") or [],
        "agent_events_latency_ms": (api.get("agent_events") or {}).get(
            "avg_e2e_latency_ms"
        ),
        "cost": cost,
        "billable_messages": msgs,
        "billable_tokens": toks,
        "cost_per_conversation": pct(cost, threads) if cost is not None else None,
        "top_insights": api.get("top_insights") or [],
        "errors": bundle.get("errors") or [],
    }


# --------------------------------------------------------------------- outcomes
def outcomes(bundle: dict, profile: Profile) -> dict:
    by_conv: dict[str, list] = defaultdict(list)
    for t in bundle["turns"]:
        by_conv[t["conversation_id"]].append(t)
    person = {p["customer"]: p for p in bundle["customers"]}

    convs = []
    not_reached = 0
    for cid, ts in by_conv.items():
        if not any(t["steps"] for t in ts):
            not_reached += 1
            continue
        c = classify_conversation(ts)
        p = person.get(ts[0].get("customer"), {})
        c.update(
            conversation_id=cid,
            customer=p.get("label", ""),
            started=min(t["timestamp"] or 0 for t in ts),
            turns=len(ts),
            eligible=p.get("eligible"),
            reason=p.get("reason", ""),
            intent=p.get("intent", "Unknown (no text)"),
        )
        c["bucket"] = resolution_bucket(c, profile)
        c["summary"] = bundle.get("summaries", {}).get(cid, "")
        convs.append(c)
    convs.sort(key=lambda c: c["started"])

    eligible = [c for c in convs if c["eligible"] is not False]
    n = len(eligible)
    buckets = Counter(c["bucket"] for c in eligible)
    case = buckets["case"]
    contact_only = buckets["contact_only"]
    resolved = sum(buckets[b] for b in RESOLVED_IN_CHAT)

    outcome_rows: list[_OutcomeRow] = []
    for key, spec in profile.outcomes.items():
        if key.startswith("_"):
            continue
        k = sum(1 for c in eligible if key in c["outcomes"])
        events = sum(c["outcomes"].get(key, 0) for c in eligible)
        outcome_rows.append(
            {
                "key": key,
                "label": spec["label"],
                "conversations": k,
                "rate": pct(k, n),
                "events": events,
            }
        )

    intents = defaultdict(list)
    for c in eligible:
        intents[c["intent"]].append(c)
    intent_rows = sorted(
        (
            {
                "intent": name,
                "conversations": len(cs),
                "share": pct(len(cs), n),
                "resolved": pct(
                    sum(1 for c in cs if c["bucket"] in RESOLVED_IN_CHAT), len(cs)
                ),
                "case": pct(sum(1 for c in cs if c["bucket"] == "case"), len(cs)),
                "failed_or_no_reply": pct(
                    sum(1 for c in cs if c["bucket"] in ("attempt_failed", "no_reply")),
                    len(cs),
                ),
            }
            for name, cs in intents.items()
        ),
        key=lambda r: -r["conversations"],
    )

    not_eligible = Counter(c["reason"] for c in convs if c["eligible"] is False)
    review = [
        c
        for c in eligible
        if c["bucket"] in ("attempt_failed", "no_reply", "contact_only", "case")
    ]
    bucket_labels = profile.bucket_labels

    return {
        "conversations": len(convs),
        "not_reached": not_reached,
        "eligible": n,
        "not_eligible": len(convs) - n,
        "not_eligible_reasons": dict(not_eligible.most_common()),
        "text_available": bundle["source"] == "webhooks",
        "resolved_in_chat_rate": pct(resolved, n),
        "case_rate": pct(case, n),
        "contact_only_rate": pct(contact_only, n),
        "containment": None if not n else 1 - case / n,
        "containment_strict": None if not n else 1 - (case + contact_only) / n,
        "answered_no_tool_rate": pct(buckets["answered_no_tool"], n),
        "attempt_failed_rate": pct(buckets["attempt_failed"], n),
        "no_reply_rate": pct(buckets["no_reply"], n),
        "bookings": sum(
            r["events"]
            for r in outcome_rows
            if profile.outcomes[r["key"]].get("group") == "booked"
        ),
        "cases": sum(
            r["events"]
            for r in outcome_rows
            if profile.outcomes[r["key"]].get("group") == "case"
        ),
        "carts": sum(
            r["conversations"]
            for r in outcome_rows
            if profile.outcomes[r["key"]].get("group") == "cart"
        ),
        "buckets": [
            {
                "key": k,
                "label": bucket_labels[k],
                "conversations": buckets[k],
                "rate": pct(buckets[k], n),
            }
            for k, _ in RESOLUTION_ORDER
        ],
        "bucket_labels": bucket_labels,
        "labels": {k: profile.label(k) for k in DEFAULT_LABELS},
        "outcomes": outcome_rows,
        "intents": intent_rows,
        "review": review,
        "all": convs,
    }


HISTORY_FIELDS = [
    "date",
    "threads",
    "conversations",
    "conversations_analysed",
    "tool_calls",
    "coverage",
    "customers_wrote",
    "reach_rate",
    "reply_p50_ms",
    "reply_p90_ms",
    "over_20s",
    "tool_error_rate",
    "handoffs_now",
    "eligible",
    "resolved_in_chat_rate",
    "case_rate",
    "contact_only_rate",
    "containment",
    "containment_strict",
    "answered_no_tool_rate",
    "attempt_failed_rate",
    "no_reply_rate",
    "bookings",
    "cases",
    "carts",
    "cost",
    "cost_per_conversation",
]


def history_row(date: str, ops: dict, out: dict) -> dict:
    merged = {"date": date, **ops, **out}
    return {k: merged.get(k) for k in HISTORY_FIELDS}
