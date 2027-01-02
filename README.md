# Upload Ledger / Views Tracker

A light editorial creator workspace for tracking YouTube channels, upload schedules and manual view refreshes. Each email/password account has its own MySQL-backed records and analytics.

## Deploy to Hostinger
1. Connect the **Node.js web application** to this repository, branch `main`. Express, Node.js 22.x or newer, repository root, entry file `server.js`, npm. No frontend build step.
2. Assign the existing MySQL database and configure `DATABASE_URL` or `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`. Keep all secrets in the hosting environment.
3. Set `NODE_ENV=production` and `APP_ORIGIN` to the exact HTTPS website origin (no trailing slash). Keep the previous `ADMIN_PASSWORD` only if migration of old records is needed. `ADMIN_USERNAME` is no longer used.
4. Deploy/redeploy. The app automatically creates the new users, sessions and per-user state tables without deleting the previous table. Check `/live` and `/health` before testing signup, login and persistence across browsers.
5. Register an account with an email address and a unique password of at least 8 characters (prefer a longer unique passphrase). The website does not send verification or password-reset emails; email ownership is not verified. Add email verification and recovery before a wider public launch.

## Administrator panel
Open `/admin` on the same HTTPS site. Configure `ADMIN_PANEL_EMAIL` and `ADMIN_PANEL_PASSWORD` (a unique password of at least 12 characters) in Hostinger environment variables and redeploy. This is a separate login, not the public signup or legacy admin password. Without both values, admin access is disabled. Never place real credentials in GitHub.
The administration dashboard lists registered users, account signup dates, tracked channels, videos, saved view totals and last refresh details. Search by email or channel, open a user, and inspect their channel tags, videos, counts and recorded times. Administrators can delete a channel after confirming the account, channel and video count; this removes only that channel’s tracked videos, tags and saved views. The admin refresh reads saved data from MySQL; it does not fetch YouTube views. The dashboard sums tracked records rather than deduplicating the same video across accounts. Admin sessions are separate, expire after eight hours, and are invalidated when administration credentials change. The app does not return user password hashes. The public signup discloses authorized administrator access and tracked-channel removal. Enable email verification and recovery before a broader public launch.

## Organize channels and videos with tags
Add your own comma-separated tags when creating a channel or recording a video. Edit tags later from the channel or video details. Filter channel cards by matching channel or video tags, and filter a channel’s video history by video tag. Labels are account-private, case-insensitive for filtering, and included in JSON backups and CSV exports. Existing records have no tags until edited. Up to 12 tags, 40 characters each, per record or channel. No database migration is required because tags are stored in the existing versioned state payload.

## Tasks and campaigns
The Tasks navigation item opens a per-account task list. Enter a campaign or work name and optional HTTP/HTTPS link. The list displays an external-link icon instead of the raw URL. Add up to 12 comma-separated custom tags per task, shown below the campaign name. Search by task name or tag, filter by tag or status (To do, In progress, Completed), and edit or delete records. Tasks are saved within the existing versioned MySQL payload, included in backup/import, and not exposed through admin account-detail responses. Limit: 500 tasks per account.

## Channel deletion and fixed refresh
Users may delete a channel from its card or channel detail; administrators can delete a channel from a selected user’s account. A confirmation identifies the channel and number of videos, and deletion is revision-checked and atomic. Deletion removes saved tracker records only, never actual YouTube content. The fixed refresh action stays visible in both dashboards. User refresh first reloads current saved records and then fetches latest public YouTube view counts. Admin refresh reads current database records. No automatic refresh.

## Transfer existing tracker data
The old single-dashboard table remains intact. If it contains data and the prior admin password is configured, sign up, open your empty account and click **Import previous tracker**. Enter the prior administrator password to copy the legacy records; no other account can import without that password. Remove that environment variable after migration if no longer needed.

Alternatively, export **Backup records** from the original tracker and import the JSON into your new account. Duplicate video IDs are skipped. Exported backups are private and must not be committed to GitHub.

## Security and storage
Passwords are salted and hashed using scrypt; session tokens are random, stored as digests, with HttpOnly, Secure (production) and SameSite cookies, a 30-day lifetime and logout revocation. Requests use origin checks and account-scoped database queries; authentication attempts are limited in-process. Versioned state rejects stale writes. An account-change header prevents an old browser tab from saving into a different signed-in account. Use HTTPS. Back up the MySQL database regularly; email/password verification and recovery are not implemented.

Adding a video retrieves its current available public view count together with title and publication time. This initial count is saved as the baseline, not counted as growth. Later view refresh happens only when the user clicks a refresh button. Public YouTube watch-page data and oEmbed are used without a YouTube API key. YouTube may block or omit metadata; saved counts are retained, and the first successful count establishes a baseline. Exact publication time is shown when exposed; otherwise recorded time/date is labeled. Today/yesterday totals are cumulative views of videos uploaded on those dates, not views earned on those days.

## Local development
Node 22+, MySQL, `npm install`, `node --env-file=.env server.js`. Set `NODE_ENV=development` and `APP_ORIGIN=http://localhost:3000` for local testing. Never commit credentials. Use `npm run check` and, with Node 24, `node --experimental-test-module-mocks tests/integration.mjs` to test simulated DB and YouTube behavior.

### Administrator password reset
Open a user account in /admin and choose **Reset password**. Enter the new password twice (8–128 characters) and re-enter the separate administrator password. Existing user sessions are revoked atomically, and saved account records are preserved. Existing passwords are never displayed or recoverable; the new password is stored only as a salted hash. No additional environment variables are needed.

Password storage compatibility: new scrypt hashes use 32-byte keys and occupy 97 characters, fitting the existing password column. The previous 161-character format and its exact 160-character truncated form are supported and upgraded after a successful login. Malformed hashes fail safely; administrators can reset an affected account if needed. No database migration is required.

### Reliable video view counts
The default no-key mode attempts public watch-page metadata and exact primary-video count text. YouTube sometimes restricts hosting-server requests, so a count is not guaranteed. For the official source, enable YouTube Data API v3 in Google Cloud, create an API key restricted to YouTube Data API v3, and set YOUTUBE_API_KEY in Hostinger environment variables. Do not commit the key. The app uses the official API for a batch of video IDs when configured and falls back to public metadata if the API request fails. The home total and channel totals include only tracked videos with known counts; new empty channels have no count, and missing counts are not treated as zero. Refresh remains manual.

### Daily tasks
Open Daily tasks from the dashboard or navigation. The monthly checklist has independent Video made and Uploaded ticks for each calendar date. Unchecked past dates display crosses, the current date remains pending, and future dates cannot be checked. This is calculated in the browser local timezone; only explicit checks are saved, and no automatic YouTube refresh is triggered. Past dates may be corrected. Previous months are accessible; records are private per account and preserved in JSON backups without database migration.

### Publication timestamps and channel tracker
With YOUTUBE_API_KEY configured, the official public video publication timestamp is saved as ISO UTC and displayed in the viewer’s local time. Refresh also corrects older recorded timestamps. Nonpublic or unavailable publication times are not fabricated; link-entry-only timestamps are excluded from publication-day summaries and the channel-by-date tracker. The main dashboard matrix shows dates horizontally and channels vertically, with upload count, saved views, time and video links. Browse 7, 14 or 30 days using previous/next controls.

### Channel daily / monthly checklist
The Daily tasks page now starts in Daily mode, listing channels vertically with independent Video made and Uploaded checks, publication times and saved views. Monthly mode lists channels vertically and every date of the selected month horizontally, with both checks and linked video times/views per cell. Crosses are derived for unchecked past dates, future checks are disabled, and manual refresh is unchanged. The new per-channel entries are stored in the account state and backup, separately from the prior generic checklist, which remains under Previous general checklist without copying its marks to unrelated channels. Deleting a tracked channel removes only that channel’s new checklist entries.

Daily channel entries also support an optional 250-character plain-text note, editable in both Daily and Monthly views. A note can be saved independently of the completion ticks; it remains in private account storage and backups until removed.

If another tab saves first, the browser reloads the latest revision and re-applies independent changes to channel/date checklist fields (made, uploaded, note), retaining other saved workspace data. The server still rejects stale revisions. Competing edits to the same note or other incompatible changes are not silently overwritten; download a backup or copy drafts before reloading. No schema migration is required.


### Campaign details and Channel Tracker graphs
Campaign tasks optionally store a channel name (choose an existing channel or enter any name), a short note of up to 250 characters and up to 12 comma-separated tags. All are searchable and saved in the existing private account payload. Existing campaigns remain valid without the optional fields.

Click **Graph** in Channel tracker to open three on-demand analytics modes:
- **Daily videos**: latest cumulative saved views and number of videos by publication date, with individual video breakdown on day selection.
- **First 24 hours**: per-video first-day view observations and a 0–24-hour time-axis chart for a selected video. Only actual timestamped observations within 24 hours of a confirmed YouTube publication time are included; the most recent observation per elapsed hour is kept. Older missing observations cannot be backfilled from public view counts. Refresh manually during the first day to build the graph.
- **Last refresh**: latest saved views and comparable changes since the previous successful count, with unavailable counts and failed refreshes identified.

Observations are kept with each video in the existing MySQL state payload and JSON backup. No schema migration or automatic refresh is required.
