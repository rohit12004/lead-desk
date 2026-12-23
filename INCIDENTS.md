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

## 3. Leads list takes several seconds to load

- **Symptom:** Loading the leads list takes several seconds once there are a few hundred leads.
- **How I found it:** I inspected `GET /api/leads` in `server/app.js` and saw a `leads.map()` loop that ran separate queries per lead to fetch the owner's name and count its notes. I verified this with a test that wrapped `db.prepare` to count SQL statements during the request. With 20 leads (10 assigned), `GET /api/leads` executed 32 queries instead of 2.
- **Root cause:** This was an N+1 query problem. For 400 seeded leads (~267 assigned), one page load issued ~668 SQL queries (1 for the leads list + ~267 owner lookups + 400 note counts). Because the production hosted SQLite database adds ~10 ms of network latency per query, that meant ~6.7 seconds per request.
- **Fix:** Replaced the per-lead loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users` for `owner_name` and a `LEFT JOIN` against a grouped subquery (`SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id`) with `COALESCE(..., 0)` for `notes_count`.
- **Verification:** The query-count test in `test/leads.test.js` failed before the fix (32 queries for 20 leads) and passes after the fix (2 total queries: 1 for auth, 1 for the leads list), with accurate `owner_name` and `notes_count` values including unassigned leads and leads with 0 notes.

## 4. Sales manager can see Accounts team leads

- **Symptom:** A sales manager can see leads belonging to the Accounts team.
- **How I found it:** I checked `leadScope()` in `server/lib/access.js` and saw that `manager` shared the same condition as `admin` (`1 = 1`), contradicting the documented rule right above it that managers should only see their own team's leads. While checking where `leadScope()` is used in `server/app.js`, I also found that `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope()` at all, allowing direct access by lead ID across teams.
- **Root cause:** Missing role scoping for `manager` in `leadScope()` (`admin` and `manager` both returned `1 = 1`), plus missing authorization checks on the single-lead detail and add-note endpoints (IDOR).
- **Fix:** Split `manager` into its own branch in `server/lib/access.js` returning `{ where: 'leads.team = ?', params: [user.team] }`. Applied `leadScope(req.user)` to the `WHERE` clause of both `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`, returning `404` when a lead is outside the user's scope so IDs from other teams are not leaked.
- **Verification:** Added a test in `test/leads.test.js` verifying that a sales manager only sees sales leads in `GET /api/leads`, gets `404` when reading or annotating an accounts lead by ID, and that admins still see all leads. It failed before the fix and passes after.

## 5. Notes show up empty after the latest database migration

- **Symptom:** After migration `003_notes_content.sql`, every existing note on every lead displays as empty.
- **How I found it:** I inspected `data/lead-desk.db` and found that all 399 notes had `content = null` while `body` still held the note text. Checking `server/migrations/003_notes_content.sql` showed `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matches zero rows right after adding the nullable `content` column. I also noticed `server/seed.js` only inserted into `body` and left `content` as `NULL`.
- **Root cause:** Inverted `NULL` check in `003_notes_content.sql` (`IS NOT NULL` instead of `IS NULL`), combined with `GET /api/leads/:id` reading `notes.content AS text`. Because migrations `001`–`003` have already been applied in production, `003_notes_content.sql` must not be edited.
- **Fix:** Added a new migration `server/migrations/004_backfill_notes_content.sql` running `UPDATE notes SET content = body WHERE content IS NULL;`, leaving `003_notes_content.sql` untouched. Also updated `server/seed.js` to populate both `body` and `content` when seeding notes.
- **Verification:** Added a migration test in `test/leads.test.js` that applies `001`–`003` into a temp directory, inserts a legacy note with only `body` populated, then runs `migrate(db)` to apply `004` and asserts `GET /api/leads/:id` returns the note text. It failed before the fix (`null`) and passes after (`'Old note'`). Also ran `npm run migrate` locally to backfill all 399 notes in `data/lead-desk.db`.

## 6. Duplicate thank-you emails and duplicate leads

- **Symptom:** Some visitors receive the thank-you email twice, and their enquiry appears twice in the leads list.
- **How I found it:** I traced `EnquiryForm.jsx` and `POST /api/leads` in `server/app.js`. The form already generates a UUID `submission_id`, but it never disables the **Send** button while submitting, `leads.submission_id` has no `UNIQUE` constraint in `001_init.sql`, and `POST /api/leads` awaits `mailer.send()` *before* inserting into `leads`. Firing two concurrent `POST /api/leads` requests with the same `submission_id` created 2 leads and 2 outbox emails.
- **Root cause:** Missing idempotency enforcement across all three layers:
  1. No database uniqueness constraint on `leads.submission_id`.
  2. Email was sent before the database insert, so even a pre-insert `SELECT` check would suffer from a check-then-act (TOCTOU) race condition when two taps or retries arrive simultaneously.
  3. The frontend did not disable the submit button during an in-flight request.
- **Fix:**
  1. Added `server/migrations/005_unique_submission_id.sql` creating a partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` (allowing multiple `NULL` values for callers that omit `submission_id`).
  2. Updated `POST /api/leads` in `server/app.js` to validate/trim `submission_id`, insert into `leads` **first** using `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`, and only call `mailer.send()` when `result.changes === 1`. Duplicate submissions return `200` with the existing lead's `id` and send no email.
  3. Added a `submitting` state in `web/src/EnquiryForm.jsx` to ignore repeat submits and disable the **Send** button while a request is in flight.
- **Verification:** Added a concurrent double-submit test in `test/leads.test.js` using `Promise.all` with the same `submission_id`, asserting statuses `[200, 201]`, identical returned lead IDs, exactly 1 row in `leads`, and exactly 1 row in `outbox`, while requests without `submission_id` still create separate leads. Ran `npm run migrate` and `npm run build` as well.