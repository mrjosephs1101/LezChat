import { neon } from '@neondatabase/serverless';
import { createRealtime, rawSql } from '@neon/realtime/server';

const ROOM_CODE = /^[A-Z0-9]{6}$/;
let sqlClient;
let realtimeClient;

function getDatabaseUrl() {
  return process.env.LC_STORAGE_POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL;
}

function getSql() {
  const url = getDatabaseUrl();
  if (!url) throw new Error('Database is not configured.');
  if (!sqlClient) sqlClient = neon(url);
  return sqlClient;
}

function getRealtime() {
  const secret = process.env.LC_STORAGE_NEON_REALTIME_SECRET ||
    process.env.NEON_REALTIME_SECRET;
  const databaseUrl = getDatabaseUrl();

  if (!secret || !databaseUrl) {
    throw new Error('Neon Realtime is not configured.');
  }

  if (!realtimeClient) {
    const databaseName = decodeURIComponent(
      new URL(databaseUrl).pathname.replace(/^\/+/, '')
    );

    if (!databaseName) throw new Error('Could not determine the database name.');

    realtimeClient = createRealtime({
      secret,
      db: databaseName
    });
  }

  return realtimeClient;
}

function respond(res, status, body) {
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return respond(res, 405, { error: 'Method not supported.' });
  }

  const { kind, code: rawCode } = req.body || {};
  const code = String(rawCode || '').trim().toUpperCase();

  if (!ROOM_CODE.test(code) || !['messages', 'signals'].includes(kind)) {
    return respond(res, 400, { error: 'Invalid live subscription request.' });
  }

  try {
    const sql = getSql();
    const rooms = await sql`
      SELECT code FROM rooms WHERE code = ${code} LIMIT 1
    `;

    if (!rooms.length) {
      return respond(res, 404, { error: 'That chat room was not found.' });
    }

    let query;

    if (kind === 'messages') {
      query = rawSql(
        `SELECT id, sender, message_text AS text, image_url AS image,
                image_name AS "imageName",
                to_char(created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD HH24:MI:SS') AS time
         FROM (
           SELECT id, sender, message_text, image_url, image_name, created_at
           FROM messages
           WHERE room_code = $1
           ORDER BY id DESC
           LIMIT 100
         ) recent
         ORDER BY id ASC`,
        [code]
      );
    } else {
      query = rawSql(
        `SELECT id, call_id, sender_id, target_id, signal_type, payload,
                to_char(created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD HH24:MI:SS') AS time
         FROM (
           SELECT id, call_id, sender_id, target_id, signal_type, payload, created_at
           FROM call_signals
           WHERE room_code = $1
           ORDER BY id DESC
           LIMIT 200
         ) recent
         ORDER BY id ASC`,
        [code]
      );
    }

    const sealed = await getRealtime().seal({ query });
    return respond(res, 200, sealed);
  } catch (error) {
    console.error('LezChat live-query error:', error);
    return respond(res, 503, {
      error: 'Realtime subscriptions are unavailable. Check Neon Realtime configuration.'
    });
  }
}
