# LezChat Vercel backend migration

This migration replaces the InfinityFree PHP/MySQL API with a Vercel Node.js Function, Neon PostgreSQL, and Vercel Blob.

## Files

- `api/index.js` — replacement API; preserves the existing `create`, `join`, `send`, `signal`, `messages`, and `signals` actions.
- `vercel.json` — rewrites the old `/api.php` URL to `/api`, so existing HTML and `call.js` can keep their current request URLs.
- `migrations/001_initial_postgres.sql` — PostgreSQL schema.
- `package.json` — serverless database and Blob dependencies.
- `.gitignore` — ignores local environment files and generated folders.
- `.env.example` — placeholder names for local development only.

## Existing Vercel resources

The `lezchat` Vercel project already has:
- A ready Neon integration resource named `lezchat-neon-db`, connected to Production and Preview.
- An active public Blob store named `lezchat-blob`, connected to Production and Preview.

The API reads `LC_STORAGE_POSTGRES_URL` and `BLOB_READ_WRITE_TOKEN` from those project environment variables. The secret values are not included in this repository.

## Setup

1. In the Neon SQL Editor for the database connected to the `lezchat` Vercel project, run `migrations/001_initial_postgres.sql`.
2. **Delete the old root-level `api.php` file from the repository.** This is required: Vercel gives filesystem files precedence over rewrites, so `/api.php` must no longer exist as a static file for the compatibility rewrite to work.
3. Keep `LC_STORAGE_POSTGRES_URL` and `BLOB_READ_WRITE_TOKEN` available in Vercel Production and Preview environments.
4. Deploy to a Preview deployment and test creating a room, joining it from another browser, sending text, sending an image, and completing a WebRTC call.
5. Merge only after Preview tests pass.

## API compatibility

The `vercel.json` rewrite keeps existing frontend calls to `/api.php` working after the old PHP file is deleted. The response JSON shapes and action names are preserved. Message images now store Blob URLs in PostgreSQL rather than Base64 strings.

## Important migration notes

- Existing MySQL rows are not copied by this schema migration. Export and import old rooms/messages/signals separately if you need historical chats.
- Existing Base64 images in MySQL are not automatically uploaded to Blob. They need a one-time migration script.
- WebRTC media still travels peer-to-peer. The API stores signaling messages only; this does not provide a TURN relay. Add a TURN service for networks where direct peer connections fail.
- The existing app identifies participants by room code and client-generated peer IDs, not account authentication. Anyone who obtains a room code can join. Add rate limits and stronger room membership controls before treating rooms as private.
- Blob images use public URLs, matching the existing app's directly rendered image behavior. Anyone with an image URL can view that image.
- The existing call client polls signaling every 800 ms. This migration preserves that protocol; it does not convert it to WebSockets.

## Secrets

The old repository contained a tracked `.env.local`. Remove it from Git tracking and rotate any credentials it contained. Keep real `.env.local` files untracked. The database password pasted into the conversation must also be rotated in InfinityFree before the old database is retired.
