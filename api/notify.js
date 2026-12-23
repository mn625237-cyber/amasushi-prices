const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAppCheck } = require('firebase-admin/app-check');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { getClientFingerprint, claimRequest } = require('../lib/request-guard');

const app = getApps().length ? getApps()[0] : initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_CREDENTIALS))
});
const appCheck = getAppCheck(app);
const db = getFirestore(app);

const ADMIN_UID = 'jmarGOcrLfd0ryIk2fS3mgltqC73';
const APP_ID = '1:972743740267:web:24eb04cf828b545a41da2e';
const ALLOWED_ORIGIN = 'https://amasushi-prices.vercel.app';
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;
const PAYLOAD_LIMITS = { os: 160, browser: 40, device: 80 };

function validatePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const expectedFields = ['eventId', ...Object.keys(PAYLOAD_LIMITS)];
  if (Object.keys(body).length !== expectedFields.length || Object.keys(body).some(key => !expectedFields.includes(key))) {
    return null;
  }
  if (typeof body.eventId !== 'string' || !EVENT_ID_PATTERN.test(body.eventId)) return null;

  const result = { eventId: body.eventId };
  for (const field of Object.keys(PAYLOAD_LIMITS)) {
    const value = body[field];
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    if (!normalized || normalized.length > PAYLOAD_LIMITS[field] || /[\u0000-\u001f\u007f]/.test(normalized)) return null;
    result[field] = normalized;
  }
  return result;
}

function validTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{13}$/.test(value)) return false;
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) && Math.abs(Date.now() - timestamp) <= 30000;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Firebase-AppCheck, X-Timestamp');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (req.headers.origin !== ALLOWED_ORIGIN) return res.status(403).json({ error: 'Forbidden origin' });

  const contentType = req.headers['content-type'] || '';
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }
  if (!validTimestamp(req.headers['x-timestamp'])) return res.status(403).json({ error: 'Expired request' });

  const payload = validatePayload(req.body);
  if (!payload) return res.status(400).json({ error: 'Invalid notification payload' });

  const appCheckToken = req.headers['x-firebase-appcheck'];
  if (typeof appCheckToken !== 'string' || !appCheckToken || appCheckToken.length > 8192) {
    return res.status(401).json({ error: 'verification_failed' });
  }
  try {
    const decodedToken = await appCheck.verifyToken(appCheckToken, { consume: true });
    if (decodedToken.appId !== APP_ID || decodedToken.alreadyConsumed) {
      console.info('[notify]', 'app_check_rejected');
      return res.status(401).json({ error: 'verification_failed' });
    }
  } catch (error) {
    console.info('[notify]', 'app_check_rejected', error?.code || 'unknown');
    return res.status(401).json({ error: 'verification_failed' });
  }

  const fingerprint = getClientFingerprint(req);
  if (!fingerprint) return res.status(503).json({ error: 'request_context_unavailable' });

  let claim;
  try {
    claim = await claimRequest(db, {
      scope: 'notify',
      fingerprint,
      eventId: payload.eventId,
      maxPerMinute: 2,
      maxPerHour: 12,
      dedupeMs: 60 * 60 * 1000
    });
  } catch (error) {
    console.error('[notify]', 'rate_limit_store_error', error?.code || 'unknown');
    return res.status(503).json({ error: 'Unable to accept notification request' });
  }

  if (claim.duplicate) return res.status(200).json({ success: true, duplicate: true });
  if (!claim.allowed) {
    if (claim.retryAfterSeconds) res.setHeader('Retry-After', String(claim.retryAfterSeconds));
    return res.status(429).json({ error: 'rate_limited' });
  }

  let tokenRef;
  let tokens;
  try {
    tokenRef = db.collection('fcm_tokens').doc(ADMIN_UID);
    const doc = await tokenRef.get();
    if (!doc.exists) return res.status(200).json({ success: false, note: 'No token yet' });
    const stored = doc.data() || {};
    const storedTokens = Array.isArray(stored.tokens)
      ? stored.tokens.filter(token => typeof token === 'string' && token.trim())
      : [];
    const legacyToken = typeof stored.token === 'string' && stored.token.trim()
      ? [stored.token]
      : [];
    tokens = [...new Set([...legacyToken, ...storedTokens])];
    if (!tokens.length) return res.status(200).json({ success: false, note: 'Empty token' });
  } catch (error) {
    console.info('[notify]', 'firestore_error', error?.code || 'unknown');
    return res.status(500).json({ error: 'Firestore error' });
  }

  const time = new Date().toLocaleTimeString('ar-EG', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Cairo'
  });
  const notifTitle = '🛵 زيارة جديدة — اما سوشي';
  const notifBody = `${payload.os} · ${payload.browser} · ${payload.device} · ${time}`;

  try {
    const messaging = getMessaging(app);
    let successCount = 0;
    const batchSize = 500;

    for (let offset = 0; offset < tokens.length; offset += batchSize) {
      const tokenBatch = tokens.slice(offset, offset + batchSize);
      const response = await messaging.sendEachForMulticast({
        tokens: tokenBatch,
        data: { title: notifTitle, body: notifBody },
        webpush: {
          headers: { Urgency: 'high' },
          fcmOptions: { link: ALLOWED_ORIGIN }
        }
      });
      successCount += response.successCount;

      const invalidTokens = response.responses
        .map((result, index) => ({ result, token: tokenBatch[index] }))
        .filter(({ result }) => !result.success && [
          'messaging/registration-token-not-registered',
          'messaging/invalid-registration-token'
        ].includes(result.error?.code))
        .map(({ token }) => token);

      if (invalidTokens.length) {
        try {
          await tokenRef.update({ tokens: FieldValue.arrayRemove(...invalidTokens) });
          console.info('[notify]', 'fcm_token_pruned', invalidTokens.length);
        } catch (error) {
          console.info('[notify]', 'token_prune_error', error?.code || 'unknown');
        }
      }
    }

    if (successCount > 0) {
      console.info('[notify]', 'fcm_sent', successCount);
      return res.status(200).json({ success: true });
    }
    console.info('[notify]', 'fcm_all_failed', tokens.length);
    return res.status(500).json({ error: 'FCM error' });
  } catch (error) {
    console.info('[notify]', 'fcm_error', error?.code || 'unknown');
    return res.status(500).json({ error: 'FCM error' });
  }
};
