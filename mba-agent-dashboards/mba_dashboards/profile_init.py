# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Draft a business profile from a list of tool names.

The guesses come from the tool name only, so every draft carries a `_todo` list of what a
person must confirm before the numbers can be trusted (success markers, care contact,
intents). Nothing here calls a tool or reads tool output.
"""

from __future__ import annotations

import csv
import re
from datetime import datetime, timedelta
from pathlib import Path

# Names the platform adds on its own; they are not your business tools.
PLATFORM_TOOLS = re.compile(
    r"^(read|bash|load_skill|complete_silently|update_lead_qualification_status|save_leads|search_business_knowledge"
    r"|search_unstructured_knowledge|request_handoff|send_chat_summary)$|enrichment|^refresh_\w*token$|^register_device$"
)
SUPPORT = re.compile(r"ticket|case|complaint|escalat")
SHOPPING = re.compile(r"cart|checkout|payment|basket|pay_link|paylink")
WRITE = re.compile(
    r"^(create|cancel|initiate|raise|place|book|submit|exchange|request|schedule|reschedule|confirm)_"
)
LOOKUP = re.compile(
    r"^(list|get|track|search|find|fetch|check|lookup|verify|browse|resolve|view|show)_"
)

DEFAULT_VERDICTS = {
    "_about": "How one tool call is judged from its status and output. Checked in this order: blocked, benign, error/timeout status, dropped, booked, fail, ok. The patterns below are generic starting points: replace them with your tools' real markers.",
    "blocked_patterns": ["^blocked:", "^Not executed:"],
    "benign_patterns": ["NOT_FOUND", "NO_DATA_AVAILABLE", "tool step ended before"],
    "dropped_patterns": ["DROPPED_UNKNOWN_EVENTS"],
    "booked_patterns": ['"booked"\\s*:\\s*true'],
    "fail_patterns": [
        '"success"\\s*:\\s*false',
        '"isError"\\s*:\\s*true',
        '"error"\\s*:\\s*\\{',
    ],
}

DEFAULT_ELIGIBILITY = {
    "_about": "Rule-based, no AI. Applied only when customer message text is available (webhook export). A conversation is NOT eligible when every customer message matches one of these.",
    "stop": "^\\W*(stop|unsubscribe|stop messages?|stop sending)\\W*$",
    "auto_reply": "thank you for (contacting|reaching|your message|messaging)|we will (get back|contact|respond)|our team will|business hours|this is an automated|auto.?reply|currently unavailable|out of office",
    "ack_only": "^\\W*(thank(s| you)?|thx|ok(ay|k)?|hi+|hello|hey|good (morning|night)|nice|great|welcome|👍|🙏|done|yes|no)\\W*$",
    "link_only": "^\\s*https?://\\S+\\s*$",
}

DEFAULT_INTENTS = [
    {
        "label": "Asked for a person / complaint",
        "pattern": "\\b(agent|human|executive|representative|customer care|customer service|customer support|call me|call ?back|real person|complain|complaint)\\b|(talk|speak|chat) (to|with) (a |an |the |your |some )?(person|team|someone|support|staff)",
    },
    {
        "label": "Order / delivery / return",
        "pattern": "\\b(order|orders|ordered|deliver|delivery|delivered|track|tracking|shipped|courier|return|exchange|replace|cancel|cancelled|pickup|parcel|received|wrong|damaged|late|delay|delayed)\\b",
    },
    {
        "label": "Bill / payment / refund",
        "pattern": "\\b(bill|invoice|receipt|payment|pay|paid|refund|refunded|charged)\\b",
    },
    {
        "label": "Shopping / products / offers",
        "pattern": "\\b(buy|price|cost|size|stock|offers?|coupon|discount|sale|cart|checkout|menu|catalog(ue)?)\\b",
    },
]

DEFAULT_THRESHOLDS = {
    "_about": "When a row on the operational dashboard is flagged. Rates are 0-1, latencies in ms.",
    "tool_error_watch": 0.05,
    "tool_error_act": 0.15,
    "tool_latency_watch_ms": 3000,
    "tool_latency_act_ms": 8000,
    "reply_p90_watch_ms": 15000,
    "reply_p90_act_ms": 25000,
    "slow_turn_ms": 20000,
}


def short_name(name: str) -> str:
    """membrane__integration_123_api__create_return -> create_return."""
    return name.strip().split("__")[-1]


def read_tool_names(path: str | Path) -> list[str]:
    text = Path(path).read_text(encoding="utf-8-sig")
    lines = text.splitlines()
    if lines and "," in lines[0] and "tool_name" in lines[0].lower():
        reader = csv.DictReader(lines)
        col = next(
            (c for c in reader.fieldnames or [] if c.strip().lower() == "tool_name"),
            None,
        )
        if col is None:
            raise ValueError(
                f"{path}: the header mentions tool_name but has no column named exactly 'tool_name'"
            )
        names = [row.get(col, "") for row in reader]
    else:
        names = [line.split("#", 1)[0] for line in lines]
    return list(dict.fromkeys(n.strip() for n in names if n.strip()))


def tool_names_from_api(client, settings, days: int = 30) -> list[str]:
    end = datetime.now(settings.tz).date() - timedelta(days=1)
    start = end - timedelta(days=max(1, min(days, 30)) - 1)
    rows = client.tool_call_insights(start.isoformat(), end.isoformat())
    rows = sorted(rows, key=lambda r: -(r.get("thread_count") or 0))
    return list(dict.fromkeys(r["tool_name"] for r in rows if r.get("tool_name")))


def humanise(name: str) -> str:
    return name.replace("_", " ").strip().capitalize()


def classify(name: str) -> dict:
    """Guess one tool's entry from its name. Returns the tools[] entry plus an outcome spec and a note."""
    short = short_name(name)
    low = short.lower()
    match = re.escape(short) + "$"
    if PLATFORM_TOOLS.search(low):
        return {"entry": {"match": match, "kind": "internal"}, "note": None}
    if SUPPORT.search(low) and not low.startswith(
        ("get_", "list_", "track_", "search_")
    ):
        return {
            "entry": {
                "match": match,
                "kind": "support",
                "outcome": "case_raised",
                "on": ["ok", "booked"],
            },
            "outcome": (
                "case_raised",
                {"label": "Support case raised", "group": "case"},
            ),
            "note": f"{short}: guessed SUPPORT (case raised on ok). Confirm a successful call really creates a case, and add its failure marker to verdicts.fail_patterns.",
        }
    if SHOPPING.search(low) and not LOOKUP.match(low):
        key = f"{low}_ok"
        return {
            "entry": {"match": match, "kind": "shopping", "outcome": key, "on": ["ok"]},
            "outcome": (key, {"label": humanise(short), "group": "cart"}),
            "note": f"{short}: guessed SHOPPING (counts as a cart/checkout conversion on ok). Confirm, or move it to lookup.",
        }
    if WRITE.match(low):
        key = f"{low}_done"
        return {
            "entry": {
                "match": match,
                "kind": "write",
                "outcome": key,
                "on": ["booked", "ok"],
            },
            "outcome": (key, {"label": humanise(short), "group": "booked"}),
            "note": f'{short}: guessed WRITE (booked on ok). Find the marker a real success returns (e.g. a status or confirmation field), add it to verdicts.booked_patterns, then set "on": ["booked"]; add its failure markers to verdicts.fail_patterns.',
        }
    if LOOKUP.match(low) or SHOPPING.search(low):
        kind = (
            "shopping"
            if SHOPPING.search(low) or low.startswith(("search_", "browse_"))
            else "lookup"
        )
        return {
            "entry": {
                "match": match,
                "kind": kind,
                "outcome": "data_lookup",
                "on": ["ok"],
            },
            "outcome": (
                "data_lookup",
                {
                    "label": "Answered from the customer's data",
                    "group": "answered_with_data",
                },
            ),
            "note": None,
        }
    return {
        "entry": {"match": match, "kind": "lookup"},
        "note": f"{short}: name gives no hint. Left as a plain lookup with no outcome; set kind (write/support/shopping/lookup/internal) and an outcome if it matters.",
    }


def draft_profile(names: list[str], business_name: str = "My Brand") -> dict:
    tools, outcomes, todo = [], {}, []
    seen = set()
    for n in names:
        c = classify(n)
        if c["entry"]["match"] in seen:
            continue
        seen.add(c["entry"]["match"])
        tools.append(c["entry"])
        if c.get("outcome"):
            outcomes.setdefault(*c["outcome"])
        if c.get("note"):
            todo.append(c["note"])
    tools.append({"match": ".*", "kind": "lookup"})
    todo += [
        "name: set the business name shown on the dashboards.",
        "contact_patterns: add regexes for the care phone number and email your agent gives out (empty = the care-line bucket never fires). Add examples.contact with one literal value for the demo.",
        "verdicts: replace the generic patterns with your tools' real success/failure markers (read a few tool outputs in your own logs).",
        "intents: adjust the keyword rules to your customers' words and languages.",
        "labels: reword the dashboard phrases (care contact name, what a booking is) if the defaults don't fit.",
        "Run python3 -m mba_dashboards demo --profile <this file> to check it loads, then delete this _todo list.",
    ]
    return {
        "name": business_name,
        "_about": f"Draft generated by profile-init from {len(names)} tool names. Tool names are matched as regexes against the name the insights APIs report. Review _todo before trusting the numbers.",
        "_todo": todo,
        "verdicts": DEFAULT_VERDICTS,
        "tools": tools,
        "outcomes": {
            "_about": "group decides which resolution bucket a conversation lands in (booked, cart, case, answered_with_data). Any other group is listed but does not change the bucket.",
            **outcomes,
        },
        "contact_patterns": [],
        "contact_closing_patterns": [
            "\\bif (nothing|it|the refund|your refund|the amount)\\b.*\\b(arrive|reach|credit|reflect|show)",
            "\\bin the meantime\\b",
            "\\bif you (still )?(need|have) (any )?(more|further|other)\\b",
            "\\bfor (any|more) (other )?(help|queries|questions)\\b",
        ],
        "labels": {
            "_about": "Dashboard wording. Remove a key to use the neutral default.",
            "contact": "care contact",
            "booked_actions": "a booking action",
            "bookings": "Actions booked",
        },
        "eligibility": DEFAULT_ELIGIBILITY,
        "intents": DEFAULT_INTENTS,
        "thresholds": DEFAULT_THRESHOLDS,
    }
