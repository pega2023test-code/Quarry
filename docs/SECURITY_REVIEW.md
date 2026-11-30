# Quarry security review (M8)

An independent read of the engine's service-role use, the internal credentials route, SSRF defences and the API routes, plus two checks in a real Chromium. Findings and what was done.

## Fixed

| # | Finding | Fix |
|---|---|---|
| 1 | **Every run would have failed:** the engine asked for keys while the job was still `queued`, and the credentials route serves only working jobs. (Tests had faked the credentials.) | The run handler claims `queued` to `running` first (conditional), and does nothing if a cancel landed first. Also closes the cancel race (#6). |
| 2 | Project members could read `settings_snapshot` (with the operator's unit costs) through their own session. | The snapshot no longer holds unit costs; the engine reads them from the live settings. |
| 3 | A project writer could write `quarry_schedules` rows directly, skipping the plan permission, the cap and timing checks, and naming anyone as the person alerted. | Migration `0013` removes the write policy; the API writes with the service role after its checks. |
| 4 | WebSockets are not covered by request routing: a page could probe internal ports. | Every WebSocket is refused (checked in real Chromium: 1 connection without the guard, 0 with it). Subresource requests to loopback were also confirmed blocked in real Chromium. |
| 5 | A reservation refunded after a queue failure made the next approval of that job free. | Migration `0013`: a settled reservation is replaced by a new one that takes credits again (tested on real Postgres). |
| 6 | Cancel race and a free discovery phase. | Conditional claim (see 1). |
| 7 | Organization or project admins could pin a model on the platform's own key. | A pinned model applies only to the customer's own key. |
| 8 | A genuine quote could be paired with an invented value; page text could steer scoring. | A value is kept only if its evidence contains it; page text is labelled untrusted in every prompt. |
| 9 | A job whose engine died stayed `running` with credits held. | Worker sweeper ends silent jobs (20 min running, 60 min queued), keeps results, settles credits. |
| 11 | IPv6 6to4, Teredo and local-use NAT64 ranges were not blocked. | Added in the engine and in the Node `safeFetch`. |
| 12 | Retention could be starved by long-retention jobs. | Already paged by `finished_at` (fixed before the review landed). |

## Accepted, with the reason

- **#10 One shared `ENGINE_INTERNAL_TOKEN`, not bound to a job.** A leaked token plus an active job id returns that organization's keys. Mitigations in place: the route is not reachable from browsers, is rate-limited per address and per job, serves only working jobs, and is for one internal service. If the engine ever runs somewhere less trusted, switch to an HMAC token over `job_id` and expiry.
- **DNS rebinding in the browser.** The browser re-resolves names itself, so a short-TTL record can slip past the per-request address check. Closing it needs **network-level egress rules on the engine host** (block private ranges and 169.254.169.254). This is a deployment requirement, not an option.

## Checked and sound

Engine database scoping and its table allow-list; the PostgREST `in.(...)` filter (values quoted and escaped); credit settlement (idempotent, locked); credentials route authentication, org scoping, platform key-name prefixes, no secrets in logs; HTTP SSRF (connection pinned to the validated address, every redirect hop re-checked, no scraped link is ever fetched); the webhook export; XSS (values render as text, links go through `safeHref`); spreadsheet formula injection; authorization on every route; the settings cascade (narrow-only at resolve time, so direct writes cannot widen limits).
