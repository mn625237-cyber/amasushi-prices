const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAppCheck } = require('firebase-admin/app-check');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

// ── Init Firebase Admin (مرة واحدة فقط) ──
const app = getApps().length ? getApps()[0] : initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_CREDENTIALS))
});
const appCheck = getAppCheck(app);
const db = getFirestore(app);

const ADMIN_UID = 'jmarGOcrLfd0ryIk2fS3mgltqC73';
const APP_ID = '1:972743740267:web:24eb04cf828b545a41da2e';
const ALLOWED_ORIGIN = 'https://amasushi-prices.vercel.app';
const PAYLOAD_LIMITS = { os: 80, browser: 40, device: 80 };

function validatePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const fields = Object.keys(PAYLOAD_LIMITS);
  if (Object.keys(body).some(key => !fields.includes(key))) return null;
  const result = {};
  for (const field of fields) {
    const value = body[field];
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    if (!normalized || normalized.length > PAYLOAD_LIMITS[field] || /[\u0000-\u001f\u007f]/.test(normalized)) return null;
    result[field] = normalized;
  }
  return result;
}

module.exports = async (req, res) => {
  // ── CORS ──
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Firebase-AppCheck, X-Timestamp');

  if (req.method === 'OPTIONS') {
    console.info('[notify]', 'preflight');
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    console.info('[notify]', 'method_not_allowed');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ── Origin Check ──
  const origin = req.headers.origin || '';
  if (origin !== ALLOWED_ORIGIN) {
    console.info('[notify]', 'origin_rejected');
    return res.status(403).json({ error: 'Forbidden origin' });
  }

  // ── Timestamp Check (أحدث من 30 ثانية) ──
  const timestamp = req.headers['x-timestamp'];
  const ts = typeof timestamp === 'string' && /^\d{13}$/.test(timestamp)
    ? Number(timestamp)
    : 0;
  if (!ts || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > 30000) {
    console.info('[notify]', 'expired_timestamp');
    return res.status(403).json({ error: 'Expired request' });
  }

  // ── Firebase App Check ──
  const appCheckToken = req.headers['x-firebase-appcheck'];
  if (typeof appCheckToken !== 'string' || !appCheckToken) {
    console.info('[notify]', 'missing_app_check');
    return res.status(401).json({ error: 'verification_failed' });
  }

  try {
    const decodedToken = await appCheck.verifyToken(appCheckToken);
    if (decodedToken.appId !== APP_ID) {
      console.info('[notify]', 'app_id_mismatch');
      return res.status(401).json({ error: 'app_id_mismatch' });
    }
  } catch (e) {
    console.info('[notify]', 'app_check_invalid', e.code);
    return res.status(401).json({ error: 'verification_failed' });
  }

  // ── Request Content-Type and payload validation ──
  const contentType = req.headers['content-type'] || '';
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    console.info('[notify]', 'bad_content_type');
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }

  const payload = validatePayload(req.body);
  if (!payload) {
    console.info('[notify]', 'invalid_payload');
    return res.status(400).json({ error: 'Invalid notification payload' });
  }

  // ── جيب FCM Tokens ──
  let tokenRef;
  let tokens;
  try {
    tokenRef = db.collection('fcm_tokens').doc(ADMIN_UID);
    const doc = await tokenRef.get();
    if (!doc.exists) {
      console.info('[notify]', 'no_token_doc');
      return res.status(200).json({ success: false, note: 'No token yet' });
    }
    const stored = doc.data() || {};
    const storedTokens = Array.isArray(stored.tokens)
      ? stored.tokens.filter(token => typeof token === 'string' && token.trim())
      : [];
    const legacyToken = typeof stored.token === 'string' && stored.token.trim()
      ? [stored.token]
      : [];
    tokens = [...new Set([...legacyToken, ...storedTokens])];
    if (!tokens.length) {
      console.info('[notify]', 'no_token_doc');
      return res.status(200).json({ success: false, note: 'Empty token' });
    }
  } catch (e) {
    console.info('[notify]', 'firestore_error', e.code);
    return res.status(500).json({ error: 'Firestore error' });
  }

  // الوقت بتوقيت القاهرة
  const time = new Date().toLocaleTimeString('ar-EG', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Cairo'
  });

  const notifTitle = '🛵 زيارة جديدة — اما سوشي';
  const notifBody = `${payload.os} · ${payload.browser} · ${payload.device} · ${time}`;

  // ── إرسال FCM — data-only payload ──
  try {
    const messaging = getMessaging(app);
    let successCount = 0;
    const batchSize = 500;

    for (let offset = 0; offset < tokens.length; offset += batchSize) {
      const tokenBatch = tokens.slice(offset, offset + batchSize);
      const response = await messaging.sendEachForMulticast({
        tokens: tokenBatch,
        data: {
          title: notifTitle,
          body: notifBody
        },
        webpush: {
          headers: { Urgency: 'high' },
          fcmOptions: {
            link: ALLOWED_ORIGIN
          }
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
          await tokenRef.update({
            tokens: FieldValue.arrayRemove(...invalidTokens)
          });
          console.info('[notify]', 'fcm_token_pruned', invalidTokens.length);
        } catch (e) {
          console.info('[notify]', 'firestore_error', e.code);
        }
      }
    }

    if (successCount > 0) {
      console.info('[notify]', 'fcm_sent', successCount);
      return res.status(200).json({ success: true });
    }

    console.info('[notify]', 'fcm_all_failed', tokens.length);
    return res.status(500).json({ error: 'FCM error' });
  } catch (e) {
    console.info('[notify]', 'fcm_error', e.code);
    return res.status(500).json({ error: 'FCM error' });
  }
};
