# LezChat Turbo upgrade

This upgrade adds:
- Neon Realtime live-query feeds for messages and WebRTC signaling.
- One shared browser WebSocket for both feeds.
- Automatic renewal of Neon sealed queries before their 60-second expiry.
- Direct browser-to-Vercel-Blob uploads (no Base64 image body through the PHP-compatible API).
- Validation that only LezChat public Blob URLs are saved as message images.
- Existing HTTP polling and Base64 image handling remain as compatibility fallbacks.

## Required Neon configuration

The connected Neon integration must have Realtime enabled on the same branch/database used by LezChat. The current Vercel integration exposes these server-side variables:
- `LC_STORAGE_NEON_REALTIME_URL`
- `LC_STORAGE_NEON_REALTIME_SECRET`
- `LC_STORAGE_POSTGRES_URL`

The Realtime URL is safe to expose to the browser; the secret is not. `api/live-config.js` returns only the URL. `api/live.js` keeps the secret on the server and seals queries for a validated room code.

In Neon, enable Realtime for the production branch and allow the exact LezChat production origin (and any preview origin you test). Realtime is currently a beta product. Its live-query tables need primary keys and must not have row-level security enabled. These tables already have primary keys.

## Install and deploy

1. Merge the existing backend migration first, if it is not already deployed.
2. Add these files from this package to the repository:
   - `api/live.js`
   - `api/live-config.js`
   - `api/upload.js`
   - `realtime.js`
3. Replace `api/index.js` and `package.json` with the versions in this package.
4. Apply the exact vanilla frontend edits in `FRONTEND-TURBO-PATCH.md`.
5. Confirm the Vercel environment has `BLOB_READ_WRITE_TOKEN`, `LC_STORAGE_POSTGRES_URL`, `LC_STORAGE_NEON_REALTIME_URL`, and `LC_STORAGE_NEON_REALTIME_SECRET` in Preview and Production.
6. Deploy a Preview and test messages and calls in two separate browsers before promoting to Production.

## Important performance notes

- Neon Realtime replaces the 2-second message polling and 800ms call-signal polling with push updates. It uses one shared WebSocket connection in each browser tab.
- The initial message feed is capped at the latest 100 rows; signaling is capped at the latest 200 rows.
- Direct Blob uploads bypass the API function for the image bytes. The API only validates the room and issues a short-lived upload token.
- WebRTC carries media peer-to-peer. The database carries only signaling. A TURN relay is still needed for some restrictive networks; TURN improves connectivity, not necessarily latency.
- This is an implementation package, not a deployed change. The GitHub integration did not permit creating a branch, so no repository or production files were changed.
