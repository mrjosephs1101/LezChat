import { neon } from '@neondatabase/serverless';
import { put } from '@vercel/blob';
import { randomInt, randomUUID } from 'node:crypto';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4mb'
    }
  }
};

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DATA_CHARS = 3_000_000;
const ALLOWED_SIGNAL_TYPES = new Set([
  'offer',
  'answer',
  'ice',
  'hangup',
  'reject',
  'busy'
]);

let sqlClient;

function getSql() {
  const connectionString =
    process.env.LC_STORAGE_POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL;

  if (!connectionString) {
    throw new Error(
      'Missing database connection. Configure LC_STORAGE_POSTGRES_URL in Vercel.'
    );
  }

  if (!sqlClient) {
    sqlClient = neon(connectionString);
  }

  return sqlClient;
}

function respond(res, status, data) {
  return res.status(status).json(data);
}

function validRoomCode(code) {
  return /^[A-Z0-9]{6}$/.test(code);
}

function queryValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function parseRequestBody(req) {
  let body;
  try {
    body = req.body;
  } catch {
    return null;
  }

  if (body && typeof body === 'object' && !Buffer.isBuffer(body) && !Array.isArray(body)) {
    return body;
  }

  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Handled by the validation response below.
    }
  }

  return null;
}

function makeRoomCode() {
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)];
  }
  return code;
}

function parseSignalPayload(value) {
  const raw = value === undefined ? '{}' : value;
  let parsed;

  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > 500_000) {
      throw new Error('oversized');
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('invalid');
    }
  } else {
    parsed = raw;
    if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > 500_000) {
      throw new Error('oversized');
    }
  }

  return parsed;
}

function isLezChatBlobUrl(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname.endsWith('.public.blob.vercel-storage.com') &&
      url.pathname.startsWith('/lezchat/images/')
    );
  } catch {
    return false;
  }
}

function decodeImageData(imageData) {
  if (typeof imageData !== 'string' || imageData.length > MAX_IMAGE_DATA_CHARS) {
    throw new Error('invalid-image');
  }

  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
    imageData
  );

  if (!match) {
    throw new Error('invalid-image');
  }

  const [, mimeSubtype, encoded] = match;
  const buffer = Buffer.from(encoded, 'base64');

  if (
    buffer.length === 0 ||
    buffer.length > MAX_IMAGE_BYTES ||
    buffer.toString('base64') !== encoded
  ) {
    throw new Error('invalid-image');
  }

  return {
    buffer,
    mimeSubtype,
    extension: mimeSubtype === 'jpeg' ? 'jpg' : mimeSubtype
  };
}

async function uploadImage(image) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error('blob-not-configured');
  }

  const blob = await put(
    `lezchat/images/${randomUUID()}.${image.extension}`,
    image.buffer,
    {
      access: 'public',
      contentType: `image/${image.mimeSubtype}`,
      addRandomSuffix: false
    }
  );

  return blob.url;
}
async function handlePost(req, res) {
  const body = parseRequestBody(req);
  if (!body) {
    return respond(res, 400, { error: 'Send a valid JSON request.' });
  }

  const action = String(body.action ?? '');
  const sql = getSql();

  if (action === 'create') {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = makeRoomCode();

      try {
        await sql`
          INSERT INTO rooms (code)
          VALUES (${code})
        `;
        return respond(res, 201, { code });
      } catch (error) {
        if (error?.code === '23505') {
          continue;
        }
        throw error;
      }
    }

    return respond(res, 503, {
      error: 'Could not create a unique room code. Please try again.'
    });
  }

  const code = String(body.code ?? '').trim().toUpperCase();
  if (!validRoomCode(code)) {
    return respond(res, 400, {
      error: 'Chat codes must contain six letters or numbers.'
    });
  }

  if (action === 'join') {
    const rows = await sql`
      SELECT code
      FROM rooms
      WHERE code = ${code}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return respond(res, 404, {
        error: 'That chat room was not found. Check the code and try again.'
      });
    }

    return respond(res, 200, { ok: true });
  }

  if (action === 'signal') {
    const callId = String(body.callId ?? '');
    const senderId = String(body.senderId ?? '');
    const targetId = String(body.targetId ?? '');
    const type = String(body.type ?? '');

    if (
      !/^[a-f0-9]{32}$/.test(callId) ||
      !/^[A-Za-z0-9_-]{16,80}$/.test(senderId) ||
      (targetId !== '' && !/^[A-Za-z0-9_-]{16,80}$/.test(targetId)) ||
      !ALLOWED_SIGNAL_TYPES.has(type)
    ) {
      return respond(res, 400, { error: 'Invalid call signal.' });
    }

    let payload;
    try {
      payload = parseSignalPayload(body.payload);
    } catch (error) {
      return respond(res, 400, {
        error: error.message === 'oversized'
          ? 'Invalid or oversized call data.'
          : 'Invalid or oversized call data.'
      });
    }

    const roomRows = await sql`
      SELECT code
      FROM rooms
      WHERE code = ${code}
      LIMIT 1
    `;

    if (roomRows.length === 0) {
      return respond(res, 404, { error: 'That chat room was not found.' });
    }

    await sql`
      INSERT INTO call_signals (
        room_code,
        call_id,
        sender_id,
        target_id,
        signal_type,
        payload
      )
      VALUES (
        ${code},
        ${callId},
        ${senderId},
        ${targetId},
        ${type},
        ${JSON.stringify(payload)}::jsonb
      )
    `;

    return respond(res, 201, { ok: true });
  }

  if (action === 'send') {
    const sender = Array.from(String(body.sender ?? '').trim())
      .slice(0, 32)
      .join('');
    const text = String(body.text ?? '').trim();
    const imageData = String(body.imageData ?? '');
    const suppliedImageUrl = String(body.imageUrl ?? '');
    const imageName = Array.from(String(body.imageName ?? '').trim())
      .slice(0, 200)
      .join('');

    if (!sender) {
      return respond(res, 400, {
        error: 'Enter your name before sending a message.'
      });
    }

    if (Buffer.byteLength(text, 'utf8') > 12_000) {
      return respond(res, 400, {
        error: 'Messages must be 12,000 characters or fewer.'
      });
    }

    if (!text && !imageData && !suppliedImageUrl) {
      return respond(res, 400, {
        error: 'Write a message or attach an image.'
      });
    }

    if (suppliedImageUrl && !isLezChatBlobUrl(suppliedImageUrl)) {
      return respond(res, 400, {
        error: 'The uploaded image URL is not a valid LezChat image.'
      });
    }

    const roomRows = await sql`
      SELECT code
      FROM rooms
      WHERE code = ${code}
      LIMIT 1
    `;

    if (roomRows.length === 0) {
      return respond(res, 404, {
        error: 'That chat room was not found. Check the code and try again.'
      });
    }

    let imageUrl = suppliedImageUrl || null;
    if (imageData) {
      let decodedImage;
      try {
        decodedImage = decodeImageData(imageData);
      } catch {
        return respond(res, 400, {
          error: 'Use a PNG, JPEG, GIF, or WebP image up to 2 MB.'
        });
      }

      try {
        imageUrl = await uploadImage(decodedImage);
      } catch (error) {
        console.error('LezChat image upload error:', error);
        return respond(res, 502, {
          error: error.message === 'blob-not-configured'
            ? 'Image storage is not configured yet.'
            : 'Could not upload the image. Please try again.'
        });
      }
    }

    const rows = await sql`
      INSERT INTO messages (
        room_code,
        sender,
        message_text,
        image_url,
        image_name
      )
      VALUES (
        ${code},
        ${sender},
        ${text},
        ${imageUrl},
        ${imageName}
      )
      RETURNING id
    `;

    return respond(res, 201, {
      ok: true,
      id: Number(rows[0].id)
    });
  }

  return respond(res, 400, { error: 'Unknown API action.' });
}

async function handleGet(req, res) {
  const action = String(queryValue(req.query?.action) ?? '');
  if (!['messages', 'signals'].includes(action)) {
    return respond(res, 400, { error: 'Unknown API action.' });
  }

  const code = String(queryValue(req.query?.code) ?? '').trim().toUpperCase();
  if (!validRoomCode(code)) {
    return respond(res, 400, {
      error: 'Chat codes must contain six letters or numbers.'
    });
  }

  const afterRaw = queryValue(req.query?.after) ?? '0';
  if (!/^\d+$/.test(String(afterRaw))) {
    return respond(res, 400, { error: 'Invalid message cursor.' });
  }

  const after = Number(afterRaw);
  if (!Number.isSafeInteger(after) || after < 0) {
    return respond(res, 400, { error: 'Invalid message cursor.' });
  }

  const sql = getSql();
  const roomRows = await sql`
    SELECT code
    FROM rooms
    WHERE code = ${code}
    LIMIT 1
  `;

  if (roomRows.length === 0) {
    return respond(res, 404, {
      error: 'That chat room was not found. Check the code and try again.'
    });
  }

  if (action === 'signals') {
    const rows = await sql`
      SELECT
        id,
        call_id,
        sender_id,
        target_id,
        signal_type,
        payload,
        to_char(
          created_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD HH24:MI:SS'
        ) AS created_at
      FROM call_signals
      WHERE room_code = ${code}
        AND id > ${after}
      ORDER BY id ASC
      LIMIT 200
    `;

    const signals = rows.map((row) => ({
      id: Number(row.id),
      callId: row.call_id,
      senderId: row.sender_id,
      targetId: row.target_id,
      type: row.signal_type,
      payload: row.payload ?? [],
      time: row.created_at
    }));

    return respond(res, 200, { signals });
  }

  const rows = await sql`
    SELECT
      id,
      sender,
      message_text,
      image_url,
      image_name,
      to_char(
        created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD HH24:MI:SS'
      ) AS created_at
    FROM messages
    WHERE room_code = ${code}
      AND id > ${after}
    ORDER BY id ASC
    LIMIT 100
  `;

  const messages = rows.map((row) => ({
    id: Number(row.id),
    sender: row.sender,
    text: row.message_text,
    image: row.image_url,
    imageName: row.image_name,
    time: row.created_at
  }));

  return respond(res, 200, { messages });
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');

  try {
    if (req.method === 'POST') {
      return await handlePost(req, res);
    }

    if (req.method === 'GET') {
      return await handleGet(req, res);
    }

    res.setHeader('Allow', 'GET, POST');
    return respond(res, 405, {
      error: 'This request method is not supported.'
    });
  } catch (error) {
    console.error('LezChat API error:', error);
    return respond(res, 503, {
      error: 'The chat service is temporarily unavailable. Please try again.'
    });
  }
}
