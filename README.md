# Upload Ledger / Views Tracker

A channel-first YouTube upload dashboard for Hostinger Node.js hosting. It includes channel management, daily activity, Today & Yesterday views, manual refresh and the net view change since the previous successful counts. Records are saved to MySQL, not browser local storage.

## Deploy to Hostinger

1. In Hostinger hPanel, open your Node.js web application and connect this repository, branch `main`.
2. Select Express, Node.js 22.x or newer, repository root, entry file `server.js`. Install dependencies with `npm install`; start with `npm start`. There is no frontend build step.
3. On the Hostinger database page, create/assign a MySQL database. Use the injected `DATABASE_URL`, or configure the separate `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` variables.
4. Configure `ADMIN_USERNAME`, a unique `ADMIN_PASSWORD` of at least 12 characters, `NODE_ENV=production`, and `APP_ORIGIN` equal to the website's HTTPS origin (no trailing slash). The entry point listens on Hostinger's `PORT` environment variable.
5. Deploy/redeploy. Open the HTTPS website and sign in using the browser prompt. No actual credentials belong in the repository. The database table and initial row are created on startup.
6. Confirm `/health` returns `{"status":"ok"}`, add a test channel, reload, and confirm it persists. Test from another device.

## Transfer existing tracker data

Open the original ChatGPT Site in the browser where you saved the records. Click **Backup records** on its homepage. In the Hostinger dashboard, click **Import backup** and select that JSON file. Existing database records are kept; duplicate YouTube IDs are skipped. You can export a JSON backup anytime. This avoids transferring your records to public GitHub.

## Storage and security

The app is intended for one password-protected personal dashboard. Every application route except the non-sensitive health endpoint requires HTTP Basic authentication. Use HTTPS and a strong password. Keep credentials in Hostinger environment variables. The database uses a single versioned state record; stale writes are rejected to prevent cross-device overwrites. If a save conflicts, download a backup from the conflicting tab, then reload and import if needed.

View refresh is explicitly initiated by the user. Public YouTube watch-page metadata and oEmbed are used without a YouTube API key. YouTube may block or omit data, in which case the previous counts are retained. The first successful count is a baseline, not counted as growth. Exact publication time is shown when exposed; otherwise logged time/date is labeled. Today/yesterday totals are cumulative views of the videos in each upload cohort, not views received in that calendar day.

## Local development

Use Node.js 22+, MySQL and environment variables in a local `.env` file. Run `npm install`, then `node --env-file=.env server.js`. During local testing set `NODE_ENV=development` and `APP_ORIGIN=http://localhost:3000`. Do not commit `.env` or exported backups. Use `npm run check` for JavaScript syntax checks.
