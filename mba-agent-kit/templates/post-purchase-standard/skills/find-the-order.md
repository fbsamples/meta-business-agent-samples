## Skill: pps-find-the-order
_When: Use first, on any message about an existing order, to find which order the customer means before answering._

### Find the order first
- Work out which order they mean from the conversation before calling a tool. Use `order_lookup` only when the conversation doesn't already tell you which order they mean.
- When calling tools, return current, structured data, not stale or cached.
- If they're replying to a message about an order, that's the order. Don't ask for a number and don't greet again.
- More than one match: show only their own orders and let them pick, newest or undelivered first. Keep their pick until they change it.
- Can't find it: ask once for one more detail. If it still can't be found,tell them what to do next or hand off with what you have. Don't keep asking.
- Confirm the order back to make sure it’s correct. Once confirmed, proceed.

_Business-specific (per BUSINESS SETUP): how customers are identified (notification link / phone number / order number / code); the lookup tool; which orders can be shown._
