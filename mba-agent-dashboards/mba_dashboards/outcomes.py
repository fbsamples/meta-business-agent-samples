# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Judge tool calls and conversations from the turns endpoint's steps.

The insights APIs report that a tool returned without an error, not what it did.
Business outcomes (a return booked, a case raised) come from the tool's own output,
judged by the rules in the business profile.
"""

from __future__ import annotations

import re
from collections import Counter

from .config import Profile

# Neutral default labels. A profile can reword any of them under labels.buckets.
RESOLUTION_ORDER = [
    ("booked", "Done in chat (action booked)"),
    ("cart", "Shopping: added to cart or checkout link"),
    ("case", "Support case raised"),
    ("attempt_failed", "Tried an action and it failed"),
    ("answered_with_data", "Answered with the customer's data"),
    ("contact_only", "Given the care contact only"),
    ("answered_no_tool", "Answered without a lookup"),
    ("no_reply", "No reply"),
]
RESOLUTION_LABELS = dict(RESOLUTION_ORDER)

# Wording used in the dashboard text. Override per business in the profile's "labels".
DEFAULT_LABELS = {
    "contact": "care contact",  # what the business's care line is called, e.g. "care phone/email"
    "contact_subject": "The care contact",  # start of "... was given as the answer"
    "booked_actions": "a booking action",  # what a "booked" outcome is, in a sentence
    "failed_actions": "An action or support-case call",  # subject of "... failed or was blocked"
    "bookings": "Actions booked",  # topline row and trend title for booked outcomes
    "carts": "Conversations with a cart add or checkout link",
    "carts_note": "Shopping conversions handed to checkout.",
}
RESOLVED_IN_CHAT = {"booked", "cart", "answered_with_data"}
FAILED = {"fail", "timeout", "blocked"}


def mask_digits(s: str) -> str:
    """Hide anything that looks like a phone, order or account number."""
    return re.sub(r"\d{5,}", lambda m: "•" * 4 + m.group(0)[-2:], s)


class Rules:
    def __init__(self, profile: Profile):
        self.profile = profile
        v = profile.verdicts
        comp = lambda key: [re.compile(p, re.S) for p in v.get(key, [])]
        self.blocked = comp("blocked_patterns")
        self.benign = comp("benign_patterns")
        self.dropped = comp("dropped_patterns")
        self.booked = comp("booked_patterns")
        self.fail = comp("fail_patterns")
        self.tools = [(re.compile(t["match"]), t) for t in profile.tools]
        self.contact = [re.compile(p, re.I) for p in profile.contact_patterns]
        self.closing = [
            re.compile(p, re.I | re.S) for p in profile.contact_closing_patterns
        ]

    def tool_spec(self, name: str) -> dict:
        for rx, spec in self.tools:
            if rx.search(name or ""):
                return spec
        return {"kind": "lookup"}

    def verdict(self, step: dict, spec: dict | None = None) -> str:
        """spec is the tool's profile entry. A tool may carry its own "booked_patterns";
        otherwise the global ones apply only to write and support tools, so a lookup whose
        output happens to say e.g. "INITIATED" is never counted as a booking."""
        spec = spec or {}
        booked = (
            [re.compile(p, re.I) for p in spec["booked_patterns"]]
            if "booked_patterns" in spec
            else (
                self.booked if spec.get("kind", "write") in ("write", "support") else []
            )
        )
        out = step.get("tool_output") or ""
        status = (step.get("status") or "").upper()
        if any(rx.search(out) for rx in self.blocked):
            return "blocked"
        if any(rx.search(out) for rx in self.benign):
            return "benign"
        if status == "TIMEOUT":
            return "timeout"
        if status == "ERROR":
            return "fail"
        if any(rx.search(out) for rx in self.dropped):
            return "dropped"
        if any(rx.search(out) for rx in booked):
            return "booked"
        if any(rx.search(out) for rx in self.fail):
            return "fail"
        return "ok"

    def contact_kind(self, text: str) -> str | None:
        """'handoff' when the care phone/email is given as the answer, 'closing' when it
        sits in a conditional or sign-off sentence after an answer, None when absent."""
        if not text or not any(rx.search(text) for rx in self.contact):
            return None
        sentences = re.split(r"(?<=[.!?])\s+|\n+", text)
        with_contact = [
            x for x in sentences if any(rx.search(x) for rx in self.contact)
        ]
        if with_contact and all(
            any(rx.search(x) for rx in self.closing) for x in with_contact
        ):
            return "closing"
        return "handoff"


DETAIL_RE = re.compile(
    r'"(?:msg|message|error|error_message|detail|stage)"\s*:\s*"([^"]{1,80})"'
)


def failure_detail(output: str) -> str:
    """A short, masked hint of why a call failed (never the raw payload)."""
    if not output:
        return ""
    if output.startswith("blocked:"):
        return mask_digits(output[:80])
    hits = DETAIL_RE.findall(output)
    return mask_digits("; ".join(dict.fromkeys(hits))[:120]) if hits else ""


def sanitise_turn(turn: dict, rules: Rules) -> dict:
    """Keep what the dashboards need; drop tool inputs/outputs and model text."""
    steps = []
    for s in turn.get("steps") or []:
        st = {
            "type": s.get("type"),
            "latency_ms": s.get("latency_ms"),
            "status": s.get("status"),
        }
        if s.get("type") == "TOOL_CALL":
            name = s.get("tool_name") or "?"
            spec = rules.tool_spec(name)
            v = rules.verdict(s, spec)
            st.update(tool_name=name, kind=spec.get("kind"), verdict=v)
            if spec.get("outcome") and v in spec.get("on", []):
                st["outcome"] = spec["outcome"]
            if v in FAILED or v == "dropped":
                st["detail"] = failure_detail(s.get("tool_output") or "")
        elif s.get("type") == "LLM_CALL":
            kind = rules.contact_kind(s.get("llm_output_preview") or "")
            st["contact"] = kind == "handoff"
            st["contact_closing"] = kind == "closing"
            st["has_output"] = bool((s.get("llm_output_preview") or "").strip())
        steps.append(st)
    return {
        "turn_id": turn.get("turn_id"),
        "conversation_id": turn.get("conversation_id"),
        "timestamp": turn.get("timestamp"),
        "e2e_latency_ms": turn.get("e2e_latency_ms"),
        "agent_event": (turn.get("agent_event") or {}).get("type"),
        "steps": steps,
    }


def classify_conversation(turns: list[dict]) -> dict:
    """turns: sanitised turns of ONE conversation, in time order."""
    outcomes: Counter = Counter()
    verdicts: Counter = Counter()
    failed_writes, done_kinds = [], set()
    contact = replied = False
    tool_calls = 0
    for t in turns:
        for s in t["steps"]:
            if s["type"] == "LLM_CALL":
                if (s.get("status") or "SUCCESS").upper() == "SUCCESS":
                    replied = True
                contact = contact or s.get("contact", False)
            elif s["type"] == "TOOL_CALL":
                if s.get("kind") == "internal":
                    continue
                tool_calls += 1
                verdicts[s["verdict"]] += 1
                if s.get("outcome"):
                    outcomes[s["outcome"]] += 1
                    done_kinds.add(s["tool_name"])
                if s.get("kind") in ("write", "support") and s["verdict"] in FAILED:
                    failed_writes.append(s["tool_name"])
    unresolved_failure = any(name not in done_kinds for name in failed_writes)
    return {
        "outcomes": dict(outcomes),
        "verdicts": dict(verdicts),
        "tool_calls": tool_calls,
        "contact": contact,
        "replied": replied,
        "unresolved_failure": unresolved_failure,
    }


def resolution_bucket(conv: dict, profile: Profile) -> str:
    groups = {profile.outcomes.get(o, {}).get("group") for o in conv["outcomes"]}
    if "booked" in groups:
        return "booked"
    if "cart" in groups:
        return "cart"
    if "case" in groups:
        return "case"
    if conv["unresolved_failure"]:
        return "attempt_failed"
    if "answered_with_data" in groups:
        return "answered_with_data"
    if conv["contact"]:
        return "contact_only"
    if conv["tool_calls"] and conv["verdicts"] and set(conv["verdicts"]) <= FAILED:
        return "attempt_failed"
    if conv["replied"]:
        return "answered_no_tool"
    return "no_reply"
