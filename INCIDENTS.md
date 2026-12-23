# Incident Report — Lead Desk

## 1. Late-night leads missing from the next morning's summary

- **Symptom:** Enquiries arriving late at night (between 12:00 AM and 5:29 AM IST) were missing from the 9:00 AM IST daily summary email.
- **How I found it:** I checked `server/lib/digest.js`, where `digestWindow()` builds the UTC time range for "yesterday" in IST. `end` had an explicit `+05:30` offset, while `start` had no timezone offset at all. To reproduce the production behaviour on my IST laptop, I ran `digestWindow()` in a child Node process with `TZ=UTC` (matching AWS Lambda). With `now = 2026-05-11T03:30:00.000Z` (9:00 AM IST), `start` came back as `2026-05-10T00:00:00.000Z` (05:30 AM IST) instead of `2026-05-09T18:30:00.000Z` (12:00 AM IST).
- **Root cause:** The comment in `digestWindow()` assumed that because AWS Lambda runs in the Mumbai region (`ap-south-1`), local server midnight is IST midnight. In reality, Lambda defaults to UTC regardless of region, so `new Date(\`${ymd}T00:00:00\`)` silently shifted the start of the window forward by 5 hours and 30 minutes, cutting off leads created between `00:00:00` and `05:29:59.999 IST`.
- **Fix:** Added the explicit IST offset to `start` in `server/lib/digest.js`:
  `const start = new Date(\`${ymd}T00:00:00.000+05:30\`);`
  and updated the comment so it no longer assumes the server clock is IST.
- **Verification:** Added a test in `test/leads.test.js` that runs `digestWindow()` under `TZ=UTC`. It failed before the fix (`start` was `2026-05-10T00:00:00.000Z`) and passes after the fix (`start` is `2026-05-09T18:30:00.000Z`).