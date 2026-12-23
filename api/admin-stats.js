const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const app = getApps().length ? getApps()[0] : initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_CREDENTIALS))
});
const auth = getAuth(app);
const db = getFirestore(app);
const ADMIN_UID = 'jmarGOcrLfd0ryIk2fS3mgltqC73';
const PRODUCTION_ORIGIN = 'https://amasushi-prices.vercel.app';
const RECENT_VISITS_LIMIT = 200;
const MAX_DAY_START_AGE_MS = 36 * 60 * 60 * 1000;

function allowedOrigin(origin) {
  if (!origin) return false;
  if (origin === PRODUCTION_ORIGIN) return true;
  return Boolean(process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`);
}

function readCount(snapshot) {
  const count = snapshot?.data?.()?.count;
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function asShortString(value, maxLength) {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-Day-Start-Ms');

  const origin = req.headers.origin || '';
  if (origin && !allowedOrigin(origin)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  if (allowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const authorization = req.headers.authorization;
  const bearer = typeof authorization === 'string' && /^Bearer\s+(.+)$/i.exec(authorization);
  if (!bearer || bearer[1].length > 8192) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const decoded = await auth.verifyIdToken(bearer[1], true);
    if (decoded.uid !== ADMIN_UID) {
      return res.status(403).json({ error: 'Forbidden' });
    }
  } catch (error) {
    console.info('[admin-stats]', 'auth_rejected');
    return res.status(401).json({ error: 'Authentication required' });
  }

  const dayStartHeader = req.headers['x-day-start-ms'];
  const dayStartMs = typeof dayStartHeader === 'string' && /^\d{13}$/.test(dayStartHeader)
    ? Number(dayStartHeader)
    : NaN;
  const now = Date.now();
  if (!Number.isSafeInteger(dayStartMs) || dayStartMs > now || dayStartMs < now - MAX_DAY_START_AGE_MS) {
    return res.status(400).json({ error: 'Invalid day start' });
  }

  try {
    const visits = db.collection('amasushi_visits');
    const searches = db.collection('amasushi_searches');
    const dayStart = new Date(dayStartMs);
    const [totalSnapshot, todaySnapshot, mobileSnapshot, searchesSnapshot, recentSnapshot] = await Promise.all([
      visits.count().get(),
      visits.where('timestamp', '>=', dayStart).count().get(),
      visits.where('device', '==', 'mobile').count().get(),
      searches.where('timestamp', '>=', dayStart).count().get(),
      visits.orderBy('timestamp', 'desc').limit(RECENT_VISITS_LIMIT).get()
    ]);

    const recentVisits = recentSnapshot.docs.map(doc => {
      const data = doc.data() || {};
      const timestamp = data.timestamp && typeof data.timestamp.toDate === 'function'
        ? data.timestamp.toDate().toISOString()
        : null;
      return {
        os: asShortString(data.os, 160),
        browser: asShortString(data.browser, 40),
        device: asShortString(data.device, 20),
        timestamp
      };
    });

    return res.status(200).json({
      total: readCount(totalSnapshot),
      today: readCount(todaySnapshot),
      mobile: readCount(mobileSnapshot),
      searchesToday: readCount(searchesSnapshot),
      recentVisits,
      recentVisitsLimit: RECENT_VISITS_LIMIT
    });
  } catch (error) {
    console.error('[admin-stats]', 'firestore_error', error?.code || 'unknown');
    return res.status(500).json({ error: 'Unable to load dashboard statistics' });
  }
};
