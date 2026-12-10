import { neon } from '@neondatabase/serverless';
import { handleUpload } from '@vercel/blob/client';

const ROOM_CODE = /^[A-Z0-9]{6}$/;
let sqlClient;

function getSql() {
  const connectionString = process.env.LC_STORAGE_POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL;

  if (!connectionString) throw new Error('Database is not configured.');
  if (!sqlClient) sqlClient = neon(connectionString);
  return sqlClient;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not supported.' });
  }

  try {
    const result = await handleUpload({
      body: req.body,
      request: req,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        let payload;
        try {
          payload = JSON.parse(clientPayload || '{}');
        } catch {
          throw new Error('Invalid upload metadata.');
        }

        const code = String(payload.code || '').trim().toUpperCase();

        if (!ROOM_CODE.test(code)) {
          throw new Error('Invalid chat room.');
        }

        if (!String(pathname).startsWith('lezchat/images/')) {
          throw new Error('Invalid upload path.');
        }

        const rooms = await getSql()`
          SELECT code FROM rooms WHERE code = ${code} LIMIT 1
        `;

        if (!rooms.length) throw new Error('That chat room was not found.');

        return {
          allowedContentTypes: [
            'image/png',
            'image/jpeg',
            'image/gif',
            'image/webp'
          ],
          maximumSizeInBytes: 2 * 1024 * 1024,
          addRandomSuffix: true,
          cacheControlMaxAge: 60 * 60 * 24 * 30,
          tokenPayload: JSON.stringify({ code })
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        // The message API stores blob.url after the browser upload completes.
        // No database write is needed here.
      }
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error('LezChat direct Blob upload error:', error);
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Image upload failed.'
    });
  }
}
