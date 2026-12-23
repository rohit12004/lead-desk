# Incident Report — Lead Desk

## 1. Late-night leads missing from the next morning's summary

- **Symptom:** Enquiries arriving late at night (between 12:00 AM and 5:29 AM IST) were missing from the 9:00 AM IST daily summary email.
- **How I found it:** I checked `server/lib/digest.js`, where `digestWindow()` builds the UTC time range for "yesterday" in IST. `end` had an explicit `+05:30` offset, while `start` had no timezone offset at all. To reproduce the production behaviour on my IST laptop, I ran `digestWindow()` in a child Node process with `TZ=UTC` (matching AWS Lambda). With `now = 2026-05-11T03:30:00.000Z` (9:00 AM IST), `start` came back as `2026-05-10T00:00:00.000Z` (05:30 AM IST) instead of `2026-05-09T18:30:00.000Z` (12:00 AM IST).
- **Root cause:** The comment in `digestWindow()` assumed that because AWS Lambda runs in the Mumbai region (`ap-south-1`), local server midnight is IST midnight. In reality, Lambda defaults to UTC regardless of region, so `new Date(\`${ymd}T00:00:00\`)` silently shifted the start of the window forward by 5 hours and 30 minutes, cutting off leads created between `00:00:00` and `05:29:59.999 IST`.
- **Fix:** Added the explicit IST offset to `start` in `server/lib/digest.js`:
  `const start = new Date(\`${ymd}T00:00:00.000+05:30\`);`
  and updated the comment so it no longer assumes the server clock is IST.
- **Verification:** Added a test in `test/leads.test.js` that runs `digestWindow()` under `TZ=UTC`. It failed before the fix (`start` was `2026-05-10T00:00:00.000Z`) and passes after the fix (`start` is `2026-05-09T18:30:00.000Z`).

## 2. "Leads today" counter drops back to zero on the live site

- **Symptom:** The dashboard's "Leads today" counter sometimes drops back to zero in production, even though it works reliably on a developer's laptop.
- **How I found it:** I inspected `GET /api/stats` and `POST /api/leads` in `server/app.js` and saw that `leadsToday` and `counterDay` were stored as in-memory JavaScript variables inside `createApp()`. To reproduce the production issue locally, I wrote a test with two separate `createApp()` instances sharing the same database (simulating two AWS Lambda containers). After posting a lead to instance 1, instance 2 returned `leadsToday: 0`.
- **Root cause:** AWS Lambda runs multiple copies of the API concurrently and shuts down idle copies. Each instance had its own separate `leadsToday` variable starting at `0`, so requests routed to a different or freshly started instance lost the count. In addition, `clock().toDateString()` depended on the server's local timezone (UTC in Lambda rather than IST), and the counter only reset on `POST /api/leads` instead of when reading `GET /api/stats` after midnight.
- **Fix:** Removed the in-memory `leadsToday` and `counterDay` state from `server/app.js`. Extracted a reusable `istDayBounds()` helper in `server/lib/digest.js` (reused by `digestWindow()`), passed `clock().toISOString()` as `created_at` in `POST /api/leads`, and updated `GET /api/stats` to query SQLite directly for leads within the current IST day.
- **Verification:** Added a test in `test/leads.test.js` that posts a lead to one `createApp()` instance, queries `/api/stats` on a second instance sharing the same DB, and advances the clock past midnight IST. It failed before the fix (instance 2 returned `0`) and passes after the fix (instance 2 returns `1`, then `0` on the next IST day).