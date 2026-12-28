const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAppCheck } = require('firebase-admin/app-check');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const {
  evaluateRequestControl,
  getClientFingerprint,
  getRequestControlRef
} = require('../lib/request-guard');

const app = getApps().length ? getApps()[0] : initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_CREDENTIALS))
});
const appCheck = getAppCheck(app);
const db = getFirestore(app);
const APP_ID = '1:972743740267:web:24eb04cf828b545a41da2e';
const PRODUCTION_ORIGIN = 'https://amasushi-prices.vercel.app';
const MAX_TIMESTAMP_AGE_MS = 30 * 1000;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;
const LIMITS = {
  visit: { maxPerMinute: 15, maxPerHour: 300, collection: 'amasushi_visits' },
  search: { maxPerMinute: 60, maxPerHour: 1200, collection: 'amasushi_searches' }
};

function validTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{13}$/.test(value)) return false;
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) && Math.abs(Date.now() - timestamp) <= MAX_TIMESTAMP_AGE_MS;
}

function validShortString(value, maxLength) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.trim().length <= maxLength
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.eventId !== 'string' || !EVENT_ID_PATTERN.test(body.eventId)) return null;

  if (body.type === 'search') {
    return Object.keys(body).length === 2 ? { type: 'search', eventId: body.eventId } : null;
  }
  if (body.type !== 'visit') return null;

  const expectedKeys = ['type', 'eventId', 'device', 'browser', 'os'];
  if (Object.keys(body).length !== expectedKeys.length || Object.keys(body).some(key => !expectedKeys.includes(key))) {
    return null;
  }
  if (!['mobile', 'desktop'].includes(body.device)) return null;
  if (!validShortString(body.browser, 40) || !validShortString(body.os, 160)) return null;
  return {
    type: 'visit',
    eventId: body.eventId,
    device: body.device,
    browser: body.browser.trim(),
    os: body.os.trim()
  };
}

function allowedOrigin(origin) {
  if (!origin) return false;
  if (origin === PRODUCTION_ORIGIN) return true;
  return Boolean(process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Firebase-AppCheck, X-Timestamp');

  const origin = req.headers.origin || '';
  if (allowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!allowedOrigin(origin)) return res.status(403).json({ error: 'Forbidden origin' });

  const contentType = req.headers['content-type'] || '';
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }
  if (!validTimestamp(req.headers['x-timestamp'])) return res.status(403).json({ error: 'Expired request' });

  const event = validateBody(req.body);
  if (!event) return res.status(400).json({ error: 'Invalid analytics payload' });

  const token = req.headers['x-firebase-appcheck'];
  if (typeof token !== 'string' || !token || token.length > 8192) {
    return res.status(401).json({ error: 'verification_failed' });
  }
  try {
    const decoded = await appCheck.verifyToken(token);
    if (decoded.appId !== APP_ID) {
      return res.status(401).json({ error: 'verification_failed' });
    }
  } catch (error) {
    console.info('[analytics]', 'app_check_rejected', error?.code || 'unknown');
    return res.status(401).json({ error: 'verification_failed' });
  }

  const fingerprint = getClientFingerprint(req);
  if (!fingerprint) return res.status(503).json({ error: 'request_context_unavailable' });

  const limit = LIMITS[event.type];
  const controlRef = getRequestControlRef(db, `analytics_${event.type}`, fingerprint);
  const eventRef = db.collection(limit.collection).doc(event.eventId);
  const now = Date.now();

  try {
    const result = await db.runTransaction(async transaction => {
      const [controlSnapshot, eventSnapshot] = await Promise.all([
        transaction.get(controlRef),
        transaction.get(eventRef)
      ]);
      if (eventSnapshot.exists) return { duplicate: true };

      const decision = evaluateRequestControl(controlSnapshot.exists ? controlSnapshot.data() : {}, {
        eventId: event.eventId,
        now,
        maxPerMinute: limit.maxPerMinute,
        maxPerHour: limit.maxPerHour
      });
      if (!decision.allowed) return decision;

      const document = { timestamp: FieldValue.serverTimestamp() };
      if (event.type === 'visit') {
        document.device = event.device;
        document.browser = event.browser;
        document.os = event.os;
      }
      transaction.create(eventRef, document);
      transaction.set(controlRef, decision.next);
      return { allowed: true };
    });

    if (result.duplicate) return res.status(200).json({ success: true, duplicate: true });
    if (!result.allowed) {
      if (result.retryAfterSeconds) res.setHeader('Retry-After', String(result.retryAfterSeconds));
      return res.status(429).json({ error: 'rate_limited' });
    }
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('[analytics]', 'firestore_error', error?.code || 'unknown');
    return res.status(500).json({ error: 'Unable to record analytics' });
  }
};
