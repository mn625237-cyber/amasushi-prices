const { createHmac } = require('node:crypto');
const { isIP } = require('node:net');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function getClientFingerprint(req) {
  const header = req.headers['x-forwarded-for']
    || req.headers['x-vercel-forwarded-for']
    || req.headers['x-real-ip'];
  const ip = typeof header === 'string' ? header.split(',')[0].trim() : '';
  const hmacKey = process.env.FIREBASE_CREDENTIALS;
  if (!isIP(ip) || typeof hmacKey !== 'string' || !hmacKey) return null;
  return createHmac('sha256', hmacKey).update(ip).digest('hex');
}

function getRequestControlRef(db, scope, fingerprint) {
  return db.collection('api_request_controls').doc(`${scope}_${fingerprint}`);
}

function evaluateRequestControl(data = {}, options = {}) {
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  const minuteBucket = Math.floor(now / MINUTE_MS);
  const hourBucket = Math.floor(now / HOUR_MS);
  const lastEventAt = Number.isSafeInteger(data.lastEventAt) ? data.lastEventAt : 0;

  if (
    typeof options.eventId === 'string'
    && data.lastEventId === options.eventId
    && now >= lastEventAt
    && now - lastEventAt <= (options.dedupeMs || HOUR_MS)
  ) {
    return { allowed: false, duplicate: true };
  }

  const minuteCount = data.minuteBucket === minuteBucket && Number.isSafeInteger(data.minuteCount)
    ? data.minuteCount
    : 0;
  const hourCount = data.hourBucket === hourBucket && Number.isSafeInteger(data.hourCount)
    ? data.hourCount
    : 0;

  if (minuteCount >= options.maxPerMinute) {
    return {
      allowed: false,
      rateLimited: true,
      retryAfterSeconds: Math.max(1, Math.ceil(((minuteBucket + 1) * MINUTE_MS - now) / 1000))
    };
  }
  if (hourCount >= options.maxPerHour) {
    return {
      allowed: false,
      rateLimited: true,
      retryAfterSeconds: Math.max(1, Math.ceil(((hourBucket + 1) * HOUR_MS - now) / 1000))
    };
  }

  return {
    allowed: true,
    next: {
      minuteBucket,
      minuteCount: minuteCount + 1,
      hourBucket,
      hourCount: hourCount + 1,
      lastEventId: options.eventId,
      lastEventAt: now,
      expiresAt: new Date(now + 60 * 60 * 1000)
    }
  };
}

async function claimRequest(db, options) {
  const ref = getRequestControlRef(db, options.scope, options.fingerprint);
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const decision = evaluateRequestControl(snapshot.exists ? snapshot.data() : {}, {
      ...options,
      now
    });
    if (decision.allowed) transaction.set(ref, decision.next);
    return decision;
  });
}

module.exports = {
  evaluateRequestControl,
  getClientFingerprint,
  getRequestControlRef,
  claimRequest
};
