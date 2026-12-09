# Meta Business Agent: daily dashboards

Two dashboards for your WhatsApp Meta Business Agent, rebuilt every day from Meta's public
**Insights + Observability APIs**:

- **Daily operations:** how much the agent handled, how fast it replied, which tools are
  failing or slow, what is waiting for your team, and what it cost.
- **Daily outcomes:** what customers got done (returns, exchanges and cancels booked, cart
  and checkout, support cases raised, order status answered), resolution and containment
  rates, the intent mix, and a list of conversations worth a human read.

It is plain Python 3.10+ with **no third-party packages**, it only **reads** data, and the
output is static HTML plus CSV that you can open locally or host internally. Everything
business-specific (your tool names, what counts as a booking, your care contact, intent
keywords, thresholds and dashboard wording) lives in a JSON **profile**, so the same code
serves any business. Two example profiles ship in `profiles/`, and `profile-init` drafts one
from your own tool names (see [Adapting to your business](#adapting-to-your-business)).

## What you get

Every day the tool writes `out/<date>/operations.html`, `out/<date>/outcomes.html`, two CSVs
(`tools.csv`, `conversations.csv`), and one row in `history/daily.csv` that feeds the trend
charts. `out/index.html` lists every day. The screenshots below come from the built-in demo
and use synthetic data for a fictional brand.

### Daily operations dashboard

![Daily operations dashboard (demo data)](docs/operations.png)

| Metric | What it tells you | Source API |
|---|---|---|
| Conversations the agent replied in | Daily volume handled by the agent | Conversation Insights (`ai_threads`) |
| Customers who wrote | Everyone who messaged the number that day | Your webhook export |
| Reached the agent | Share of those customers the agent actually answered; the rest were routed elsewhere (for example, replies to marketing templates) | Webhook export + Conversation Turns |
| Coverage of the turn-level analysis | Whether your customer list covers every conversation | Conversation Turns ÷ Conversation Insights |
| Handed off, waiting for your team | Conversations sitting with your team right now (snapshot at run time) | Conversation Insights (`ai_handoffs`) |
| Reply time: median, p90, share over 20 s | How fast customers get an answer | Conversation Turns (`e2e_latency_ms`) |
| Model time vs tool time per turn | Whether slowness comes from the AI or from your APIs | Conversation Turns (`steps[]`) |
| Tool calls and tool calls that failed | Health of your APIs as the agent sees them, including errors returned inside a success response | Conversation Turns + Tool Call Insights |
| Tool health table (per tool, flagged Watch or Act) | Volume, latency, error and timeout rates per API; blocked calls; bookings | Tool Call Insights + Conversation Turns |
| Failed tool calls, slowest replies | The exact conversations to look at, with masked error codes | Conversation Turns |
| Charges for the day, cost per conversation | Spend and unit cost | Business Agent Usage Insights |
| Top insights from Meta | Trending topics, knowledge gaps, unanswered questions | Agent Top Insights |
| Trends (last 30 days) | Conversations, reply p90, tool failures, reach, waiting handoffs, cost per conversation | `history/daily.csv` |

### Daily outcomes dashboard

![Daily outcomes dashboard (demo data)](docs/outcomes.png)

| Metric | What it tells you |
|---|---|
| Conversations, eligible conversations | Eligible conversations exclude ones where the customer only sent STOP, an auto-reply, a thank-you or a bare link |
| **Resolved in chat** | Booked an action, reached cart or checkout, or got an answer from their own order, shipment or store data, with nothing left failed |
| **Support case raised** | A support case was created through a support tool (for example `create_support_ticket` succeeded) |
| **Given the care contact only** | The care line was the answer, and nothing else happened. A care line at the end of an answered question doesn't count |
| **Containment (cases only)** | 1 − support case raised |
| **Containment (cases and care line)** | 1 − (support case raised + given the care contact only) |
| Answered without a lookup | Policy, timeline and general answers that needed no API |
| Tried an action and it failed | An action (return, cancel, order, …) or case attempt that failed or was blocked and wasn't completed later |
| No reply | The agent never replied successfully |
| Actions booked (returns, cancels, orders, … as your profile defines them); cases raised; cart or checkout conversations | Outcome counts |
| How eligible conversations ended | Each conversation once, in its most important bucket (bar chart) |
| Outcomes table | Each outcome: conversations, % of eligible, number of times |
| By what the customer asked | Intent mix from the customer's first real message, with resolved, case and failed rates per intent |
| Not eligible | Why conversations were excluded |
| Conversations to review | Failed actions, no replies, care-line-only and cases, with an optional AI summary of each |
| Trends (last 30 days) | Resolved in chat, case raised, strict containment, failed attempts, bookings, eligible volume |

Every percentage names its denominator on the page, and each topline row shows this day, the
prior day and the 7-day average. Labels such as "Given the care contact only" or "Done in
chat (action booked)" can be reworded per business in the profile (`labels`).

## Getting started

### Try it with fake data (no token)

```bash
python3 -m mba_dashboards demo                                              # retail example, opens out-demo/index.html
python3 -m mba_dashboards demo --profile profiles/example-food-ordering.json --out out-demo-food \
    --data out-demo-food/data --history out-demo-food/history/daily.csv     # food-ordering example
```

### What you need (one time)

| Item | Where it comes from |
|---|---|
| A machine or scheduler with Python 3.10+ and outbound HTTPS to `api.facebook.com` | Any server, VM or CI runner |
| **Access token**: a system user token with `whatsapp_business_messaging` (add `business_management` for cost) | Business Manager → System users → Generate token, for the app that owns the WhatsApp number |
| **Phone number ID** of the agent's WhatsApp number | WhatsApp Manager → Phone numbers, or the `metadata.phone_number_id` in any webhook |
| **Billable account ID** (optional, for cost) | Billing Hub → Accounts → Meta Business Agent accounts |
| **A daily export of incoming webhook messages** as JSON Lines, one file per day | Your webhook receiver or your Business Solution Provider. Each line is the webhook body Meta sends you. A CSV of customer numbers also works, with fewer metrics |
| **A profile** for your business | Start from an example in `profiles/`, or run `profile-init` (below) |
| API access for your business | The insights endpoints must be enabled for your number; `check` tells you |

### Run it

1. **Clone** the project, then copy the settings file:
   ```bash
   cd mba-agent-dashboards
   cp .env.example .env
   ```
2. **Fill in `.env`:** `MBA_ACCESS_TOKEN`, `MBA_ENTITY_ID` (the phone number ID), optionally
   `MBA_BILLABLE_ACCOUNT_ID`, your profile in `MBA_PROFILE`, and your business time zone in
   `MBA_TIMEZONE` (an IANA name such as `Europe/Madrid`; default `UTC`).
3. **Check access:** `python3 -m mba_dashboards check`. Each line should start with `OK`. A 403
   means the token lacks a permission or the endpoint isn't enabled for your number yet.
4. **Build yesterday's dashboards:**
   ```bash
   python3 -m mba_dashboards daily --customers exports/webhooks-{date}.jsonl --summaries 20
   ```
   `{date}` becomes the day being built (YYYY-MM-DD). Open `out/index.html`.
5. **Optional, fill in past days:**
   `python3 -m mba_dashboards backfill --start 2026-12-03 --end 2026-12-07 --customers exports/webhooks-{date}.jsonl`
6. **Schedule it daily** a little after midnight in your business time zone, once the previous
   day's webhook file is complete (the cron time below is in the server's own time zone):
   ```cron
   0 2 * * * cd /opt/mba-agent-dashboards && python3 -m mba_dashboards daily --customers exports/webhooks-{date}.jsonl --summaries 20 >> run.log 2>&1
   ```
7. **Share the output:** `out/` is static HTML. Host it on an internal web server or shared
   drive that only your team can reach, because the "Conversations to review" list identifies
   customers by the last 4 digits and can include AI summaries.

Every command accepts `--profile path/to/profile.json`, which overrides `MBA_PROFILE`.

A day with about 600 customers takes roughly 600–700 API requests. The tool stays under the
1,000-per-hour limit by itself and waits when it needs to. Re-running a day replaces that day.

## The customer list (`--customers`)

The per-turn endpoint (`insights/conversations/turns`) works one customer at a time.
**There is no API that lists conversations**, so you tell the tool whom to look up. `{date}` in
the path is replaced with the day being built. Two formats work:

| Input | What you get |
|---|---|
| **Webhook export** (`.jsonl`): one webhook body, or one `messages[]` object, per line. See `examples/webhooks.jsonl` | Everything. It enables the **eligibility filter** (STOP, auto-replies, a bare "ok", link spam), the **intent mix**, and **"customers who wrote vs reached the agent"** |
| **ID list** (`.csv` with a `customer_id`/`phone`/`bsuid` column, or `.txt`) | Outcomes and operations, but every conversation counts as eligible and there is no intent mix |

The IDs are digits-only phone numbers with the country code (`15550100001`) or BSUIDs
(`US.1234567890123456`). Prefer BSUIDs: a customer who has adopted a WhatsApp username may
have no phone number on file. The tool uses `from_user_id` from your webhooks when it's present.

The **Coverage** row on the operations dashboard compares the conversations analysed with the
agent's own conversation count. If it's well below 100%, your list is missing customers.

Conversations that come back with no agent step at all (for example replies to marketing
messages that your routing sends to another app) are counted as **not reached by the agent**
and left out of every outcome rate, so they never show up as "No reply".

## What each number means

The topline tables say, row by row, what each number counts and which endpoint it comes from.
The key definitions are below.

**How a tool call is judged** (profile `verdicts`): blocked → valid "not found" answer
(for example `CUSTOMER_NOT_FOUND`) → error/timeout → booked (`"booked":true`) →
error inside a success response (`"success":false`) → ok. The API's own `error_rate` counts
only calls that returned an error. The **Failed (real)** column also counts errors returned
inside a success response and calls blocked before they ran.

**How a conversation ends up.** Each eligible conversation is counted once, in the first
bucket that applies:

| Bucket | Rule |
|---|---|
| Done in chat | An outcome in the `booked` group (a return, cancel, order, … as the profile defines it) |
| Shopping | An outcome in the `cart` group: added to cart, checkout or payment link |
| Support case raised | An outcome in the `case` group, such as `create_support_ticket` succeeding |
| Tried an action and it failed | A `write` or `support` tool call failed or was blocked and wasn't completed later |
| Answered with the customer's data | An outcome in the `answered_with_data` group: a lookup of their orders, shipment, stores, menu, … succeeded |
| Given the care contact only | The care line was given **as the answer**. A care line in a closing or conditional sentence ("if nothing arrives in 7 days, call…") doesn't count |
| Answered without a lookup | A reply with no tool call, such as policy questions or timelines |
| No reply | No successful model reply |

**Resolved in chat** = the first, second and fifth buckets. **Containment (cases only)** =
1 − case raised. **Containment (cases and care line)** = 1 − (case raised + care phone/email only).

These are **proxies from tool results**, not a reading of the transcripts. For example, a
correct answer that needed no tool counts as "Answered without a lookup", not as resolved.
Use the "Conversations to review" list and `--summaries` to spot-check.

## What the APIs cannot show (and how the tool handles it)

| Limit | Effect here |
|---|---|
| No endpoint lists conversations | You supply the customer list. The Coverage row shows any gap |
| No transcript text, and the model output preview is truncated (about 160 characters) | Outcomes come from tool results. Care-line detection reads the preview, and a care line usually sits at the end of a reply, so **"Given the care phone/email only" undercounts** and "Containment (cases and care line)" reads high. Treat that row as a floor |
| `ai_handoffs` is a snapshot at the moment of the call | It's shown as "waiting now" for the run time, not as a daily total |
| Tool-call `thread_count` is summed per day | That's fine for daily dashboards. Don't add days together to count distinct conversations |
| Agent-event insights use **Pacific Time**; the other insights use your business time zone | It's noted on the dashboard |
| Only tools you registered are reported, with no model name, prompts or per-step tokens | Cost comes from `business_agent_insights` per day |
| 1,000 requests per hour per app and entity | The tool keeps under `MBA_HOURLY_BUDGET` (default 900) and backs off on 429. Each customer costs at least one request |

## Privacy

- Tool inputs and outputs (which can hold names, phone numbers and addresses) and model text
  are **used in memory only**. They're never written to disk. A failed call keeps only a short
  error code, with long numbers masked.
- Saved bundles (`data/`) and dashboards show customers as the **last 4 digits** and a hash.
  The hash is keyed with a per-installation secret (`MBA_HASH_SALT`, or `data/.hash_salt`, created
  once with owner-only permissions), so it cannot be reversed by hashing every phone number. Keep
  that secret: changing it re-keys every customer in your history.
  Pass `--show-customer-ids` for full IDs if your team needs to follow up, and host the output
  accordingly.
- AI summaries (`--summaries N`) are generated by Meta's summary endpoint and are written into
  the outcomes page. Leave the flag off if you don't want them stored.

## Adapting to your business

All the business logic is in one JSON profile. Two public examples show the shape:

| Profile | For |
|---|---|
| `profiles/example-retail-post-purchase.json` | Order status, shipment tracking, returns, exchanges, cancellations, support cases, some shopping |
| `profiles/example-food-ordering.json` | Store and menu, cart, coupons, checkout and payment link, order status and delivery tracking, complaints |

### Draft a profile from your tool names

```bash
# from a file: one tool name per line (# comments allowed), or a CSV with a tool_name column
python3 -m mba_dashboards profile-init --tools tools.txt --name "My Brand" --out profiles-private/mybrand.json
# or from the Tool Call Insights API (uses .env; scans the last 30 days)
python3 -m mba_dashboards profile-init --from-api --name "My Brand" --out profiles-private/mybrand.json
```

It guesses each tool's kind from its name: `create_`/`cancel_`/`initiate_`/`raise_`/`place_`… →
`write`; names containing `ticket`, `case` or `complaint` → `support`; `cart`, `checkout`,
`payment` → `shopping`; `list_`/`get_`/`track_`/`search_`… → `lookup`; platform tools (`bash`,
`read`, `*enrichment*`, …) → `internal`. Long connector names such as
`membrane__integration_123_orders__create_return` are matched on the short name at the end.
The draft carries a `_todo` list of what a person must confirm, mainly:

- the **success marker** of each write tool (what its output contains when it really booked
  something) → `verdicts.booked_patterns`, then `"on": ["booked"]`. The global booked patterns
  apply only to `write` and `support` tools; a tool can carry its own `"booked_patterns"` list
  when its marker differs or would match another tool's output;
- the **failure markers** your APIs return inside a 200 response → `verdicts.fail_patterns`;
- your **care contact** (phone, email, help page) → `contact_patterns`;
- **intent keywords** in your customers' languages.

Check it with `python3 -m mba_dashboards demo --profile profiles-private/mybrand.json`, then delete
the `_todo` list.

### Profile sections

| Section | What it controls |
|---|---|
| `tools` | Regex on the tool name → kind (`write`, `support`, `shopping`, `lookup`, `internal`), the outcome it produces, and on which verdicts. The first match wins; the last entry is a catch-all |
| `outcomes` | Label and resolution group (`booked`, `cart`, `case`, `answered_with_data`) for each outcome. Any other group is listed but never decides the bucket |
| `verdicts` | Patterns that mark blocked, benign, booked, dropped and failed calls |
| `contact_patterns`, `contact_closing_patterns` | The care phone/email, and the closing sentences that don't count as a handoff |
| `eligibility`, `intents` | Rule-based filters on the customer's own words (webhook input only) |
| `thresholds` | When a tool or the reply p90 is flagged Watch or Act |
| `labels` | Dashboard wording: what the care contact is called, what a booking is, bucket names |
| `examples` | Known cases (tool outputs → verdicts, sentences → care-line handoff or closing, messages → intents). `tests/test_profiles.py` runs them for every profile it finds |
| `demo_scenarios` | Which synthetic data the demo uses: `retail` or `food` |

After editing, run `python3 -m mba_dashboards rebuild` to re-render the saved days, and
`python3 -m unittest discover -s tests` to run the profile's examples.

### Keeping client profiles private

`profiles-private/` is git-ignored. Put real client profiles, and any client-specific run notes,
there and point `MBA_PROFILE` (or `--profile`) at them. The test suite checks those profiles too
when the folder is present, and fails if a known client name appears anywhere in the public tree.

## Files

```
mba_dashboards/api.py        read-only API client (paging, budget, back-off)
mba_dashboards/customers.py  customer list and webhook parsing, eligibility and intent rules
mba_dashboards/outcomes.py   tool-call verdicts, conversation outcomes and buckets
mba_dashboards/collect.py    pulls one day into a sanitised bundle
mba_dashboards/metrics.py    operational and outcome metrics
mba_dashboards/render.py     the HTML dashboards and CSVs
mba_dashboards/demo.py       synthetic data (fictional brands) and the fake API
mba_dashboards/profile_init.py  drafts a profile from tool names
profiles/                    public example profiles
profiles-private/            your client profiles (git-ignored)
tests/                       python3 -m unittest discover -s tests
```

API reference: developers.facebook.com, under Meta Business Agent, then **Reference > Insights**
(Conversation Insights, Tool Call Insights, Agent Event Insights, Conversation Turns,
Conversation History Summary, Agent Top Insights, Business Agent Usage Insights).
