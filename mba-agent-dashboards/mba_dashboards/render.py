# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Self-contained HTML dashboards (no external scripts, fonts or CDNs)."""

from __future__ import annotations

import html
import json
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .outcomes import DEFAULT_LABELS, RESOLUTION_LABELS

E = html.escape


# ----------------------------------------------------------------- formatting
def f_int(v):
    return "–" if v is None else f"{int(round(v)):,}"


def f_pct(v, digits=1):
    return "–" if v is None else f"{v * 100:.{digits}f}%"


def f_sec(ms):
    return "–" if ms is None else f"{ms / 1000:.1f}s"


def f_money(v):
    return "–" if v is None else f"{v:,.2f}"


def f_num(v, digits=1):
    return "–" if v is None else f"{v:.{digits}f}"


FMT = {"int": f_int, "pct": f_pct, "sec": f_sec, "money": f_money, "num": f_num}


def hhmm(ms, tz: ZoneInfo):
    if not ms:
        return "–"
    return datetime.fromtimestamp(ms / 1000, tz).strftime("%H:%M")


def pretty_day(d: str) -> str:
    return date.fromisoformat(d).strftime("%a %d %b %Y")


STATUS = {
    "ok": ("✓", "OK", "good"),
    "watch": ("▲", "Watch", "warning"),
    "act": ("■", "Act", "critical"),
    None: ("", "–", "none"),
}


def status_cell(s):
    icon, label, cls = STATUS.get(s, STATUS[None])
    return f'<span class="status {cls}"><span aria-hidden="true">{icon}</span> {label}</span>'


# ------------------------------------------------------------------- CSS / JS
CSS = """
.viz-root{color-scheme:light;--surface-1:#fcfcfb;--surface-2:#f4f3f0;--border:#e2e1dc;
--text-primary:#0b0b0b;--text-secondary:#52514e;--text-muted:#6e6d68;--series-1:#2a78d6;
--grid:#e7e6e1;--good:#0ca30c;--warning:#fab219;--critical:#d03b3b}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;
--surface-1:#1a1a19;--surface-2:#232321;--border:#3a3a37;--text-primary:#f0efec;--text-secondary:#c3c2b7;
--text-muted:#a3a29a;--series-1:#3987e5;--grid:#2e2e2b}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface-1:#1a1a19;--surface-2:#232321;--border:#3a3a37;
--text-primary:#f0efec;--text-secondary:#c3c2b7;--text-muted:#a3a29a;--series-1:#3987e5;--grid:#2e2e2b}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.viz-root{background:var(--surface-1);color:var(--text-primary);min-height:100vh;padding:24px 32px 64px}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 24px;margin-bottom:8px}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:32px 0 8px}
.sub{color:var(--text-secondary)}
nav a{color:var(--series-1);text-decoration:none;margin-right:14px}nav a.on{color:var(--text-primary);font-weight:600}
.note{color:var(--text-secondary);max-width:1000px;margin:4px 0 0}
table{border-collapse:collapse;width:100%;max-width:1200px;background:var(--surface-1)}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--text-secondary);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.02em}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.def{color:var(--text-secondary);font-size:13px}
tr.group td{background:var(--surface-2);font-weight:600}
.status{white-space:nowrap}.status.good span{color:var(--good)}.status.warning span{color:var(--warning)}
.status.critical span{color:var(--critical)}
.charts{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px;max-width:1200px}
.chart{border:1px solid var(--border);border-radius:8px;padding:10px 12px;position:relative}
.chart h3{font-size:13px;margin:0;font-weight:600}.chart .last{color:var(--text-secondary);font-size:12px}
.chart svg{display:block;width:100%;height:auto;overflow:visible}
.chart .line{fill:none;stroke:var(--series-1);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.chart .pt{fill:var(--series-1);stroke:var(--surface-1);stroke-width:2}
.chart .hit{fill:transparent;cursor:crosshair}
.chart .grid{stroke:var(--grid);stroke-width:1}.chart .axis{fill:var(--text-muted);font-size:10px}
.chart .xh{stroke:var(--text-muted);stroke-width:1;stroke-dasharray:2 3;visibility:hidden}
.tip{position:absolute;pointer-events:none;background:var(--surface-1);color:var(--text-primary);
border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.12);
visibility:hidden;white-space:nowrap;z-index:2}
.bars .row{display:grid;grid-template-columns:minmax(220px,320px) 1fr 110px;gap:10px;align-items:center;margin:4px 0;max-width:1000px}
.bars .track{height:14px;position:relative}
.bars .fill{height:14px;background:var(--series-1);border-radius:0 4px 4px 0;min-width:2px}
.bars .val{text-align:right;font-variant-numeric:tabular-nums;color:var(--text-primary)}
details{margin-top:6px}summary{cursor:pointer;color:var(--text-secondary);font-size:13px}
.empty{color:var(--text-muted);font-style:italic}
code{font-size:12px}
"""

JS = """
document.querySelectorAll('.chart').forEach(function(c){
  var tip=c.querySelector('.tip'), xh=c.querySelector('.xh');
  c.querySelectorAll('.hit').forEach(function(h){
    h.addEventListener('mouseenter',function(){
      tip.textContent=h.dataset.label; tip.style.visibility='visible';
      var r=c.getBoundingClientRect(), b=h.getBoundingClientRect();
      tip.style.left=Math.min(r.width-tip.offsetWidth-4,Math.max(4,b.left-r.left+b.width/2-tip.offsetWidth/2))+'px';
      tip.style.top='34px';
      xh.setAttribute('x1',h.dataset.x);xh.setAttribute('x2',h.dataset.x);xh.style.visibility='visible';
    });
    h.addEventListener('mouseleave',function(){tip.style.visibility='hidden';xh.style.visibility='hidden';});
  });
});
"""


# --------------------------------------------------------------------- pieces
def topline_table(
    rows: list[tuple], current: dict, history: list[dict], day: str
) -> str:
    """rows: (label, key, fmt, definition) or ('group', title)."""
    prior = [h for h in history if h["date"] < day]
    prev = prior[-1] if prior else {}
    last7 = prior[-7:]
    out = [
        '<table><thead><tr><th>Metric</th><th class="n">This day</th><th class="n">Prior day</th>'
        '<th class="n">7-day avg</th><th>What it counts</th></tr></thead><tbody>'
    ]
    for r in rows:
        if r[0] == "group":
            out.append(f'<tr class="group"><td colspan="5">{E(r[1])}</td></tr>')
            continue
        label, key, fmt, definition = r
        f = FMT[fmt]
        vals = [v for h in last7 if isinstance(v := h.get(key), (int, float))]
        avg = sum(vals) / len(vals) if vals else None
        out.append(
            f"<tr><td>{E(label)}</td><td class=n><b>{f(current.get(key))}</b></td>"
            f"<td class=n>{f(prev.get(key))}</td><td class=n>{f(avg)}</td><td class=def>{E(definition)}</td></tr>"
        )
    out.append("</tbody></table>")
    return "".join(out)


def line_chart(
    title: str, key: str, fmt: str, history: list[dict], days: int = 30
) -> str:
    pts = [
        (h["date"], v)
        for h in history[-days:]
        if isinstance(v := h.get(key), (int, float))
    ]
    f = FMT[fmt]
    if len(pts) < 2:
        last = f(pts[-1][1]) if pts else "–"
        return (
            f'<div class="chart"><h3>{E(title)}</h3><div class="last">Latest {last}</div>'
            '<p class="empty">The trend appears after two or more days are collected.</p></div>'
        )
    W, H, L, R, T, B = 300, 110, 34, 8, 8, 18
    ys = [v for _, v in pts]
    lo = 0 if min(ys) >= 0 else min(ys)
    hi = max(ys) or 1
    hi = hi * 1.1
    sx = lambda i: L + (W - L - R) * i / (len(pts) - 1)
    sy = lambda v: T + (H - T - B) * (1 - (v - lo) / (hi - lo))
    path = " ".join(
        f"{'M' if i == 0 else 'L'}{sx(i):.1f},{sy(v):.1f}"
        for i, (_, v) in enumerate(pts)
    )
    mid = (lo + hi) / 2
    step = (W - L - R) / max(1, len(pts) - 1)
    hits = "".join(
        f'<rect class="hit" x="{sx(i) - step / 2:.1f}" y="{T}" width="{step:.1f}" height="{H - T - B}" '
        f'data-x="{sx(i):.1f}" data-label="{E(pretty_day(d))}: {E(f(v))}"></rect>'
        for i, (d, v) in enumerate(pts)
    )
    lx, ly = sx(len(pts) - 1), sy(pts[-1][1])
    first_lbl = date.fromisoformat(pts[0][0]).strftime("%d %b")
    last_lbl = date.fromisoformat(pts[-1][0]).strftime("%d %b")
    table = "".join(
        f"<tr><td>{E(d)}</td><td class=n>{E(f(v))}</td></tr>" for d, v in pts
    )
    return f"""<div class="chart"><h3>{E(title)}</h3><div class="last">Latest {E(f(pts[-1][1]))}</div>
<div class="tip"></div>
<svg viewBox="0 0 {W} {H}" role="img" aria-label="{E(title)}, last {len(pts)} days">
<line class="grid" x1="{L}" x2="{W - R}" y1="{sy(lo):.1f}" y2="{sy(lo):.1f}"/>
<line class="grid" x1="{L}" x2="{W - R}" y1="{sy(mid):.1f}" y2="{sy(mid):.1f}"/>
<text class="axis" x="{L - 4}" y="{sy(mid) + 3:.1f}" text-anchor="end">{E(f(mid))}</text>
<text class="axis" x="{L - 4}" y="{sy(lo) + 3:.1f}" text-anchor="end">{E(f(lo))}</text>
<text class="axis" x="{L}" y="{H - 4}">{first_lbl}</text>
<text class="axis" x="{W - R}" y="{H - 4}" text-anchor="end">{last_lbl}</text>
<line class="xh" x1="0" x2="0" y1="{T}" y2="{H - B}"/>
<path class="line" d="{path}"/><circle class="pt" cx="{lx:.1f}" cy="{ly:.1f}" r="4"/>{hits}</svg>
<details><summary>Data</summary><table>{table}</table></details></div>"""


def bars(rows: list[tuple[str, float | None, str]]) -> str:
    """Horizontal bars: (label, share 0-1, value text)."""
    top = max((r[1] or 0) for r in rows) or 1
    out = ['<div class="bars">']
    for label, share, text in rows:
        w = 100 * (share or 0) / top
        out.append(
            f'<div class="row"><div>{E(label)}</div><div class="track"><div class="fill" style="width:{w:.1f}%"></div></div>'
            f'<div class="val">{E(text)}</div></div>'
        )
    out.append("</div>")
    return "".join(out)


def table(
    headers: list[tuple[str, bool]],
    rows: list[list[str]],
    empty: str = "Nothing to show for this day.",
) -> str:
    if not rows:
        return f'<p class="empty">{E(empty)}</p>'
    th = "".join(f'<th class="{"n" if num else ""}">{E(h)}</th>' for h, num in headers)
    body = "".join(
        "<tr>"
        + "".join(
            f'<td class="{"n" if headers[i][1] else ""}">{c}</td>'
            for i, c in enumerate(r)
        )
        + "</tr>"
        for r in rows
    )
    return f"<table><thead><tr>{th}</tr></thead><tbody>{body}</tbody></table>"


def page(
    title: str,
    profile_name: str,
    day: str,
    active: str,
    days: list[str],
    body: str,
    generated: str,
) -> str:
    nav = (
        f'<a class="{"on" if active == "ops" else ""}" href="operations.html">Operations</a>'
        f'<a class="{"on" if active == "out" else ""}" href="outcomes.html">Outcomes</a>'
        f'<a href="../index.html">All days</a>'
    )
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{E(profile_name)} · {E(title)} · {E(day)}</title>
<style>{CSS}</style></head><body><div class="viz-root">
<header><h1>{E(profile_name)} agent · {E(title)}</h1><span class="sub">{E(pretty_day(day))}</span><nav>{nav}</nav></header>
<p class="note">Generated {E(generated)} from the Meta Business Agent Insights + Observability APIs. Prior day and 7-day average come from <code>history/daily.csv</code>.</p>
{body}
</div><script>{JS}</script></body></html>"""


# -------------------------------------------------------------- the two pages
def operations_page(
    day: str,
    ops: dict,
    history: list[dict],
    profile_name: str,
    tz: ZoneInfo,
    generated: str,
    days: list[str],
) -> str:
    cur = {**ops}
    rows = [
        ("group", "Volume and reach"),
        (
            "Conversations the agent replied in",
            "threads",
            "int",
            "insights/conversations ai_threads for the day: each conversation once, however many messages.",
        ),
        (
            "Customers who wrote",
            "customers_wrote",
            "int",
            "From your webhook export: distinct customers who sent a message this day. Blank when only an ID list was supplied.",
        ),
        (
            "Reached the agent",
            "reach_rate",
            "pct",
            "Share of customers who wrote that had at least one agent turn. The rest were routed elsewhere (for example, replies to marketing templates).",
        ),
        (
            "Conversations analysed turn by turn",
            "conversations_analysed",
            "int",
            "Conversations returned by the turns endpoint for the supplied customers.",
        ),
        (
            "Coverage of the turn-level analysis",
            "coverage",
            "pct",
            "Conversations analysed ÷ conversations the agent replied in. Below 100% means the customer list missed some.",
        ),
        (
            "Handed off, waiting for your team",
            "handoffs_now",
            "int",
            "insights/conversations ai_handoffs. A snapshot at the moment of the run, not a count for the day.",
        ),
        ("group", "Speed"),
        (
            "Reply time, median",
            "reply_p50_ms",
            "sec",
            "From the agent receiving the customer's message to finishing its reply (e2e_latency_ms), customer-started turns.",
        ),
        (
            "Reply time, p90",
            "reply_p90_ms",
            "sec",
            "9 in 10 replies were faster than this.",
        ),
        (
            "Replies slower than 20 s",
            "over_20s",
            "pct",
            "Share of customer-started turns over 20 seconds. Slow turns make customers re-type.",
        ),
        ("group", "Tools"),
        (
            "Tool calls",
            "tool_calls",
            "int",
            "Calls to your registered tools seen in the turns (internal tools excluded).",
        ),
        (
            "Tool calls that failed",
            "tool_error_rate",
            "pct",
            "Errors, timeouts, blocked calls and errors returned inside a success response, ÷ calls (valid 'not found' answers excluded).",
        ),
        ("group", "Cost"),
        (
            "Charges for the day",
            "cost",
            "money",
            "business_agent_insights cost, in your Meta Business Agent account currency. Needs MBA_BILLABLE_ACCOUNT_ID.",
        ),
        (
            "Cost per conversation",
            "cost_per_conversation",
            "money",
            "Charges ÷ conversations the agent replied in.",
        ),
    ]
    body = ["<h2>Topline</h2>", topline_table(rows, cur, history, day)]
    flag_line = status_cell(ops.get("reply_p90_flag"))
    body.append(
        f'<p class="note">Reply p90 status: {flag_line}. Thresholds are set in the profile.</p>'
    )
    body.append("<h2>Trends</h2><div class=charts>")
    for t, k, f in [
        ("Conversations the agent replied in", "threads", "int"),
        ("Reply time, p90", "reply_p90_ms", "sec"),
        ("Tool calls that failed", "tool_error_rate", "pct"),
        ("Reached the agent", "reach_rate", "pct"),
        ("Handed off, waiting (at run time)", "handoffs_now", "int"),
        ("Cost per conversation", "cost_per_conversation", "money"),
    ]:
        body.append(line_chart(t, k, f, [h for h in history if h["date"] <= day]))
    body.append("</div>")

    body.append("<h2>Tool health</h2>")
    body.append(
        '<p class="note">"API" columns come from insights/tool_calls (its conversation count is summed per day). '
        '"Failed (real)" also counts errors your tool returned inside a success response and calls blocked before they ran, which the API reports as successes.</p>'
    )
    trows = [
        [
            status_cell(r["flag"]),
            E(r["tool"]),
            E(r["kind"]),
            f_int(r["conversations_api"]),
            f_int(r["calls_seen"]),
            f_sec(r["avg_latency_ms"]),
            f_pct(r["api_error_rate"]),
            f_pct(r["api_timeout_rate"]),
            f_pct(r["real_error_rate"]),
            f_int(r["errors_inside_success"]),
            f_int(r["blocked"]),
            f_int(r["booked"]),
        ]
        for r in ops["tools"]
    ]
    body.append(
        table(
            [
                ("Status", False),
                ("Tool", False),
                ("Kind", False),
                ("Conversations (API)", True),
                ("Calls seen", True),
                ("Avg latency", True),
                ("Error (API)", True),
                ("Timeout (API)", True),
                ("Failed (real)", True),
                ("Error inside success", True),
                ("Blocked", True),
                ("Booked", True),
            ],
            trows,
            "No tool calls this day.",
        )
    )

    body.append("<h2>Inside a turn</h2>")
    body.append(
        table(
            [("Measure", False), ("Value", True)],
            [
                ["Model time per turn, median", f_sec(ops["model_ms_median"])],
                ["Tool time per turn, median", f_sec(ops["tool_ms_median"])],
                ["Model calls per turn, mean", f_num(ops["llm_calls_per_turn"])],
                ["Tool calls per turn, mean", f_num(ops["tool_calls_per_turn"])],
                ["Turns per conversation, mean", f_num(ops["turns_per_conversation"])],
                ["Turns started by your agent events", f_int(ops["event_turns"])],
            ],
        )
    )

    body.append("<h2>Failed tool calls</h2>")
    body.append(
        table(
            [
                ("Time", False),
                ("Conversation", False),
                ("Tool", False),
                ("Result", False),
                ("Detail (masked)", False),
            ],
            [
                [
                    hhmm(f["timestamp"], tz),
                    f"<code>{E(str(f['conversation_id']))}</code>",
                    E(f["tool"]),
                    E(f["verdict"]),
                    E(f["detail"] or "–"),
                ]
                for f in ops["failures"][:100]
            ],
            "No failed tool calls.",
        )
    )

    body.append("<h2>Slowest replies</h2>")
    body.append(
        table(
            [
                ("Time", False),
                ("Conversation", False),
                ("Reply time", True),
                ("Model calls", True),
                ("Tools", False),
            ],
            [
                [
                    hhmm(s["timestamp"], tz),
                    f"<code>{E(str(s['conversation_id']))}</code>",
                    f_sec(s["e2e_latency_ms"]),
                    f_int(s["llm_calls"]),
                    E(s["tools"]),
                ]
                for s in ops["slowest_turns"]
            ],
        )
    )

    if ops["agent_events"]:
        body.append(
            "<h2>Agent events</h2><p class=note>Dates for this endpoint are Pacific Time. 'Processed' means the agent sent its message, not that it was delivered.</p>"
        )
        body.append(
            table(
                [
                    ("Event type", False),
                    ("Received", True),
                    ("Processed", True),
                    ("Processed %", True),
                    ("Avg time", True),
                ],
                [
                    [
                        E(r["event_type"]),
                        f_int(r["received"]),
                        f_int(r["successfully_processed"]),
                        f_pct(
                            r["successfully_processed"] / r["received"]
                            if r["received"]
                            else None
                        ),
                        f_sec(r.get("avg_e2e_latency_ms")),
                    ]
                    for r in ops["agent_events"]
                ],
            )
        )

    body.append("<h2>Top insights from Meta</h2>")
    ins = []
    for i in ops["top_insights"]:
        md = i.get("metadata") or {}
        title = (
            md.get("title")
            or md.get("name")
            or md.get("summary")
            or i.get("insight_id")
        )
        rest = "; ".join(
            f"{k}: {v}"
            for k, v in md.items()
            if v and k not in ("title", "name", "summary")
        )[:300]
        ins.append([E(str(title)), E(rest)])
    body.append(
        table([("Insight", False), ("Details", False)], ins, "No active insights.")
    )

    if ops["errors"]:
        body.append("<h2>Data notes</h2>")
        body.append(
            table(
                [("Endpoint", False), ("Status", True), ("Message", False)],
                [
                    [E(e["endpoint"]), f_int(e["status"]), E(e["error"][:300])]
                    for e in ops["errors"]
                ],
            )
        )
    return page(
        "Daily operations", profile_name, day, "ops", days, "".join(body), generated
    )


def outcomes_page(
    day: str,
    out: dict,
    history: list[dict],
    profile_name: str,
    tz: ZoneInfo,
    generated: str,
    days: list[str],
) -> str:
    L = {**DEFAULT_LABELS, **(out.get("labels") or {})}
    B = {**RESOLUTION_LABELS, **(out.get("bucket_labels") or {})}
    contact, actions = L["contact"], L["booked_actions"]
    rows = [
        ("group", "Who counts"),
        (
            "Conversations",
            "conversations",
            "int",
            "Conversations with at least one agent turn, from the turns endpoint.",
        ),
        (
            "Eligible conversations",
            "eligible",
            "int",
            "Excludes conversations whose customer only sent STOP, an auto-reply, a thank-you or a bare link (rule-based, needs the webhook export).",
        ),
        ("group", "Outcomes (share of eligible conversations)"),
        (
            "Resolved in chat",
            "resolved_in_chat_rate",
            "pct",
            f"Booked {actions}, added to cart or got a checkout link, or got an answer from a successful lookup of their own data, with no failed action left open. A proxy from tool results, not a reading of the transcript.",
        ),
        (
            B["case"],
            "case_rate",
            "pct",
            "A support-case tool call succeeded (case created through the API).",
        ),
        (
            B["contact_only"],
            "contact_only_rate",
            "pct",
            f"{L['contact_subject']} was given as the answer, and nothing above happened. A care line in a closing or conditional sentence after an answer (for example 'if nothing arrives in 7 days, call…') does not count; those patterns are in the profile.",
        ),
        ("Containment (cases only)", "containment", "pct", f"1 − {B['case'].lower()}."),
        (
            "Containment (cases and care line)",
            "containment_strict",
            "pct",
            f"1 − ({B['case'].lower()} + {B['contact_only'][0].lower() + B['contact_only'][1:]}).",
        ),
        (
            B["answered_no_tool"],
            "answered_no_tool_rate",
            "pct",
            "A reply with no tool call and none of the above: policy, timelines, general questions. Not judged for correctness.",
        ),
        (
            B["attempt_failed"],
            "attempt_failed_rate",
            "pct",
            f"{L['failed_actions']} failed or was blocked and was not completed later in the conversation.",
        ),
        (
            B["no_reply"],
            "no_reply_rate",
            "pct",
            "No successful model reply in the conversation.",
        ),
        ("group", "Counts"),
        (L["bookings"], "bookings", "int", "Successful booking calls."),
        ("Support cases raised", "cases", "int", "Successful support-case calls."),
        (L["carts"], "carts", "int", L["carts_note"]),
    ]
    body = ["<h2>Topline</h2>", topline_table(rows, out, history, day)]
    if not out["text_available"]:
        body.append(
            '<p class="note">Customer message text was not supplied (ID list only), so every conversation counts as eligible and the intent mix is unavailable. Supply a webhook export to enable both.</p>'
        )

    body.append("<h2>Trends</h2><div class=charts>")
    for t, k, f in [
        ("Resolved in chat", "resolved_in_chat_rate", "pct"),
        (B["case"], "case_rate", "pct"),
        ("Containment (cases and care line)", "containment_strict", "pct"),
        (B["attempt_failed"], "attempt_failed_rate", "pct"),
        ("Bookings", "bookings", "int"),
        ("Eligible conversations", "eligible", "int"),
    ]:
        body.append(line_chart(t, k, f, [h for h in history if h["date"] <= day]))
    body.append("</div>")

    body.append(
        "<h2>How eligible conversations ended</h2><p class=note>Each conversation is counted once, in the first bucket that applies, top to bottom.</p>"
    )
    body.append(
        bars(
            [
                (b["label"], b["rate"], f"{f_pct(b['rate'])} · {b['conversations']}")
                for b in out["buckets"]
            ]
        )
    )

    body.append("<h2>Outcomes</h2>")
    body.append(
        table(
            [
                ("Outcome", False),
                ("Conversations", True),
                ("% of eligible", True),
                ("Times", True),
            ],
            [
                [
                    E(r["label"]),
                    f_int(r["conversations"]),
                    f_pct(r["rate"]),
                    f_int(r["events"]),
                ]
                for r in out["outcomes"]
            ],
        )
    )

    if out["text_available"]:
        body.append(
            "<h2>By what the customer asked</h2><p class=note>Intent comes from the customer's first real message (keyword rules in the profile).</p>"
        )
        body.append(
            table(
                [
                    ("Intent", False),
                    ("Conversations", True),
                    ("Share", True),
                    ("Resolved in chat", True),
                    ("Case raised", True),
                    ("Failed or no reply", True),
                ],
                [
                    [
                        E(r["intent"]),
                        f_int(r["conversations"]),
                        f_pct(r["share"]),
                        f_pct(r["resolved"]),
                        f_pct(r["case"]),
                        f_pct(r["failed_or_no_reply"]),
                    ]
                    for r in out["intents"]
                ],
            )
        )
        if out["not_eligible_reasons"]:
            body.append("<h2>Not eligible</h2>")
            body.append(
                table(
                    [("Reason", False), ("Conversations", True)],
                    [
                        [E(k.replace("_", " ")), f_int(v)]
                        for k, v in out["not_eligible_reasons"].items()
                    ],
                )
            )

    body.append(
        "<h2>Conversations to review</h2><p class=note>Failed actions, no reply, care-line-only and cases. The summary column is filled when the run asks for summaries (--summaries N).</p>"
    )
    body.append(
        table(
            [
                ("Time", False),
                ("Conversation", False),
                ("Customer", False),
                ("Intent", False),
                ("Ended as", False),
                ("Outcomes", False),
                ("Summary", False),
            ],
            [
                [
                    hhmm(c["started"], tz),
                    f"<code>{E(str(c['conversation_id']))}</code>",
                    E(c["customer"]),
                    E(c["intent"]),
                    E(B[c["bucket"]]),
                    E(", ".join(sorted(c["outcomes"])) or "–"),
                    E(c["summary"] or ""),
                ]
                for c in out["review"][:200]
            ],
            "Nothing to review.",
        )
    )
    return page(
        "Daily outcomes", profile_name, day, "out", days, "".join(body), generated
    )


def index_page(profile_name: str, history: list[dict]) -> str:
    rows = [
        [
            f'<a href="{E(h["date"])}/operations.html">{E(pretty_day(h["date"]))}</a> · <a href="{E(h["date"])}/outcomes.html">outcomes</a>',
            f_int(h.get("threads")),
            f_sec(h.get("reply_p90_ms")),
            f_pct(h.get("tool_error_rate")),
            f_int(h.get("eligible")),
            f_pct(h.get("resolved_in_chat_rate")),
            f_pct(h.get("case_rate")),
            f_pct(h.get("containment_strict")),
            f_int(h.get("bookings")),
        ]
        for h in reversed(history)
    ]
    body = table(
        [
            ("Day", False),
            ("Conversations", True),
            ("Reply p90", True),
            ("Tool failures", True),
            ("Eligible", True),
            ("Resolved in chat", True),
            ("Case raised", True),
            ("Containment (strict)", True),
            ("Bookings", True),
        ],
        rows,
    )
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{E(profile_name)} agent dashboards</title><style>{CSS}</style></head><body><div class="viz-root">
<header><h1>{E(profile_name)} agent · daily dashboards</h1></header>{body}</div></body></html>"""


def write_day(
    out_dir: Path,
    day: str,
    ops: dict,
    outc: dict,
    history: list[dict],
    profile_name: str,
    tz: ZoneInfo,
) -> Path:
    generated = datetime.now(tz).strftime("%d %b %Y %H:%M %Z")
    days = [h["date"] for h in history]
    d = out_dir / day
    d.mkdir(parents=True, exist_ok=True)
    (d / "operations.html").write_text(
        operations_page(day, ops, history, profile_name, tz, generated, days)
    )
    (d / "outcomes.html").write_text(
        outcomes_page(day, outc, history, profile_name, tz, generated, days)
    )
    (out_dir / "index.html").write_text(index_page(profile_name, history))
    return d


def write_csvs(d: Path, ops: dict, outc: dict) -> None:
    import csv

    with (d / "tools.csv").open("w", newline="") as f:
        if ops["tools"]:
            w = csv.DictWriter(f, fieldnames=list(ops["tools"][0]))
            w.writeheader()
            w.writerows(ops["tools"])
    fields = [
        "conversation_id",
        "customer",
        "started",
        "turns",
        "eligible",
        "reason",
        "intent",
        "bucket",
        "outcomes",
        "tool_calls",
        "contact",
        "replied",
        "unresolved_failure",
        "summary",
    ]
    with (d / "conversations.csv").open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        for c in outc["all"]:
            w.writerow({**c, "outcomes": json.dumps(c["outcomes"])})
