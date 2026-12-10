export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not supported.' });
  }

  const url = process.env.LC_STORAGE_NEON_REALTIME_URL ||
    process.env.NEON_REALTIME_URL;

  if (!url) {
    return res.status(503).json({
      error: 'Neon Realtime URL is missing from the Vercel environment.'
    });
  }

  // The Realtime URL is a public transport endpoint. The signing secret
  // remains server-side and is never returned to the browser.
  return res.status(200).json({ url });
}
