const {
  neon
} = require('@neondatabase/serverless');

const roomCodeIsValid = (value) => /^[A-Z0-9]{6}$/.test(value);
const peerIdIsValid = (value) => /^[A-Za-z0-9_-]{16,80}$/.test(value);
const callIdIsValid = (value) => /^[a-f0-9]{32}$/.test(value);
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function send(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  return res.status(status).json(body);
}

function cleanName(value, max = 32) {
  return String(value || '').trim().slice(0, max);
}

function validDataUrl(data, prefix, maxBytes) {
  if (!data) return true;
  if (typeof data !== 'string' || data.length > Math.ceil(maxBytes * 4 / 3) + 256) return false;
  const match = data.match(prefix);
  if (!match) return false;
  try {
    return Buffer.from(match[1], 'base64').length <= maxBytes;
  } catch {
    return false;
  }
}

module.exports = async function handler(req, res) {
  const databaseUrl = process.env.LC_STORAGE_DATABASE_URL;
  if (!databaseUrl) return send(res, 503, {
    error: 'Neon is not configured. Add DATABASE_URL in Vercel project environment variables.'
  });
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, {
      error: 'This request method is not supported.'
    });
  }

  try {
    const sql = neon(databaseUrl);
    const body = req.method === 'POST' ? (req.body || {}) : {};
    const action = String(req.method === 'POST' ? body.action || '' : req.query.action || '');

    if (req.method === 'POST' && action === 'create') {
      for (let attempt = 0; attempt < 12; attempt++) {
        let code = '';
        for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
        const rows = await sql`INSERT INTO rooms (code) VALUES (${code}) ON CONFLICT (code) DO NOTHING RETURNING code`;
        if (rows.length) return send(res, 201, {
          code
        });
      }
      return send(res, 503, {
        error: 'Could not create a unique room code. Please try again.'
      });
    }

    const code = String(req.method === 'POST' ? body.code || '' : req.query.code || '').trim().toUpperCase();
    if (!roomCodeIsValid(code)) return send(res, 400, {
      error: 'Chat codes must contain six letters or numbers.'
    });

    if (req.method === 'POST' && action === 'join') {
      const rooms = await sql`SELECT code FROM rooms WHERE code = ${code} LIMIT 1`;
      if (!rooms.length) return send(res, 404, {
        error: 'That chat room was not found. Check the code and try again.'
      });
      return send(res, 200, {
        ok: true
      });
    }

    if (req.method === 'POST' && action === 'presence') {
      const peerId = String(body.peerId || '');
      const name = cleanName(body.name);
      if (!peerIdIsValid(peerId) || !name) return send(res, 400, {
        error: 'Invalid room presence.'
      });
      const rooms = await sql`SELECT code FROM rooms WHERE code = ${code} LIMIT 1`;
      if (!rooms.length) return send(res, 404, {
        error: 'That chat room was not found.'
      });
      const existing = await sql`SELECT id, last_seen < NOW() - INTERVAL '90 seconds' AS announce FROM room_presence WHERE room_code = ${code} AND peer_id = ${peerId} LIMIT 1`;
      if (existing.length) {
        const rows = await sql`UPDATE room_presence SET display_name = ${name}, last_seen = NOW() WHERE id = ${existing[0].id} RETURNING id`;
        return send(res, 200, {
          ok: true,
          joined: Boolean(existing[0].announce),
          id: Number(rows[0].id)
        });
      }
      const inserted = await sql`INSERT INTO room_presence (room_code, peer_id, display_name) VALUES (${code}, ${peerId}, ${name}) RETURNING id`;
      return send(res, 201, {
        ok: true,
        joined: true,
        id: Number(inserted[0].id)
      });
    }

    if (req.method === 'POST' && action === 'signal') {
      const callId = String(body.callId || '');
      const senderId = String(body.senderId || '');
      const targetId = String(body.targetId || '');
      const type = String(body.type || '');
      let payload = body.payload ?? {};
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          return send(res, 400, {
            error: 'Invalid call signal data.'
          });
        }
      }
      const allowedTypes = ['offer', 'answer', 'ice', 'hangup', 'reject', 'busy'];
      if (!callIdIsValid(callId) || !peerIdIsValid(senderId) || (targetId && !peerIdIsValid(targetId)) || !allowedTypes.includes(type)) return send(res, 400, {
        error: 'Invalid call signal.'
      });
      if (JSON.stringify(payload).length > 500000) return send(res, 400, {
        error: 'Call data is too large.'
      });
      const rooms = await sql`SELECT code FROM rooms WHERE code = ${code} LIMIT 1`;
      if (!rooms.length) return send(res, 404, {
        error: 'That chat room was not found.'
      });
      await sql`INSERT INTO call_signals (room_code, call_id, sender_id, target_id, signal_type, payload) VALUES (${code}, ${callId}, ${senderId}, ${targetId}, ${type}, ${JSON.stringify(payload)}::jsonb)`;
      return send(res, 201, {
        ok: true
      });
    }

    if (req.method === 'POST' && action === 'send') {
      const sender = cleanName(body.sender);
      const text = String(body.text || '').trim();
      const imageData = String(body.imageData || '');
      const imageName = String(body.imageName || '').trim().slice(0, 200);
      const audioData = String(body.audioData || '');
      const audioName = String(body.audioName || '').trim().slice(0, 200);
      const audioType = String(body.audioType || '').toLowerCase();
      const imagePattern = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/;
      const audioPattern = /^data:audio\/(?:mpeg|wav|x-wav|ogg|mp4|aac|webm|flac);base64,([A-Za-z0-9+/=]+)$/;
      if (!sender) return send(res, 400, {
        error: 'Enter your name before sending a message.'
      });
      if (text.length > 12000) return send(res, 400, {
        error: 'Messages must be 12,000 characters or fewer.'
      });
      if (imageData && audioData) return send(res, 400, {
        error: 'Attach one file at a time.'
      });
      if (!text && !imageData && !audioData) return send(res, 400, {
        error: 'Write a message or attach a file.'
      });
      if (!validDataUrl(imageData, imagePattern, 2 * 1024 * 1024)) return send(res, 400, {
        error: 'Images must be PNG, JPEG, GIF, or WebP and 2 MB or smaller.'
      });
      if (!validDataUrl(audioData, audioPattern, 2 * 1024 * 1024)) return send(res, 400, {
        error: 'Audio must be a supported audio file and 2 MB or smaller.'
      });
      if (audioData && !/^audio\/(mpeg|wav|x-wav|ogg|mp4|aac|webm|flac)$/.test(audioType)) return send(res, 400, {
        error: 'That audio format is not supported.'
      });
      const rooms = await sql`SELECT code FROM rooms WHERE code = ${code} LIMIT 1`;
      if (!rooms.length) return send(res, 404, {
        error: 'That chat room was not found. Check the code and try again.'
      });
      const inserted = await sql`INSERT INTO messages (room_code, sender, message_text, image_data, image_name, audio_data, audio_name, audio_type) VALUES (${code}, ${sender}, ${text}, ${imageData || null}, ${imageName}, ${audioData || null}, ${audioName}, ${audioType}) RETURNING id`;
      return send(res, 201, {
        ok: true,
        id: Number(inserted[0].id)
      });
    }

    if (req.method !== 'GET' || !['messages', 'signals', 'presence', 'ice-config'].includes(action)) return send(res, 400, {
      error: 'Unknown API action.'
    });
    const after = Number(req.query.after || 0);
    if (!Number.isSafeInteger(after) || after < 0) return send(res, 400, {
      error: 'Invalid message cursor.'
    });
    const rooms = await sql`SELECT code FROM rooms WHERE code = ${code} LIMIT 1`;
    if (!rooms.length) return send(res, 404, {
      error: 'That chat room was not found. Check the code and try again.'
    });

    if (action === 'ice-config') {
      let iceServers = [];
      if (process.env.TURN_SERVERS) {
        try {
          const configured = JSON.parse(process.env.TURN_SERVERS);
          if (Array.isArray(configured)) iceServers = configured;
        } catch {
          return send(res, 503, { error: 'TURN_SERVERS must be a valid JSON array.' });
        }
      } else if (process.env.TURN_URLS && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
        iceServers = [{
          urls: process.env.TURN_URLS.split(',').map((url) => url.trim()).filter(Boolean),
          username: process.env.TURN_USERNAME,
          credential: process.env.TURN_CREDENTIAL
        }];
      }
      return send(res, 200, { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, ...iceServers] });
    }

    if (action === 'presence') {
      const people = await sql`SELECT id, peer_id, display_name FROM room_presence WHERE room_code = ${code} AND id > ${after} AND last_seen >= NOW() - INTERVAL '90 seconds' ORDER BY id ASC LIMIT 100`;
      return send(res, 200, {
        people: people.map((person) => ({
          id: Number(person.id),
          peerId: person.peer_id,
          name: person.display_name
        }))
      });
    }
    if (action === 'signals') {
      const signals = await sql`SELECT id, call_id, sender_id, target_id, signal_type, payload, created_at FROM call_signals WHERE room_code = ${code} AND id > ${after} AND created_at > NOW() - INTERVAL '10 minutes' ORDER BY id ASC LIMIT 500`;
      return send(res, 200, {
        signals: signals.map((signal) => ({
          id: Number(signal.id),
          callId: signal.call_id,
          senderId: signal.sender_id,
          targetId: signal.target_id,
          type: signal.signal_type,
          payload: signal.payload,
          time: signal.created_at
        }))
      });
    }
    const rows = await sql`SELECT id, sender, message_text, image_data, image_name, audio_data, audio_name, audio_type, created_at FROM messages WHERE room_code = ${code} AND id > ${after} ORDER BY id ASC LIMIT 100`;
    return send(res, 200, {
      messages: rows.map((message) => ({
        id: Number(message.id),
        sender: message.sender,
        text: message.message_text,
        image: message.image_data,
        imageName: message.image_name,
        audio: message.audio_data,
        audioName: message.audio_name,
        audioType: message.audio_type,
        time: message.created_at
      }))
    });
  } catch (error) {
    console.error('LezChat API error:', error);
    return send(res, 500, {
      error: 'The chat service encountered a problem. Check your Neon setup and try again.'
    });
  }
};
