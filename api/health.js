module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = process.env.FIREBASE_CREDENTIALS;
  const out = {
    node: process.version,
    hasEnv: typeof raw === 'string' && raw.length > 0,
    envLength: typeof raw === 'string' ? raw.length : 0,
    envStartsWithBrace: typeof raw === 'string' ? raw.trim().startsWith('{') : false
  };
  try {
    const parsed = JSON.parse(raw);
    out.parsed = true;
    out.hasProjectId = typeof parsed.project_id === 'string';
    out.hasClientEmail = typeof parsed.client_email === 'string';
    out.hasPrivateKey = typeof parsed.private_key === 'string';
  } catch (error) {
    out.parsed = false;
    out.parseError = error.name;
  }
  try {
    const { cert, initializeApp, getApps } = require('firebase-admin/app');
    out.adminModule = true;
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(raw)) });
    out.initialized = true;
  } catch (error) {
    out.initialized = false;
    out.initError = error.code || error.name;
    out.initMessage = String(error.message).slice(0, 180);
  }
  try {
    const { getAppCheck } = require('firebase-admin/app-check');
    out.appCheckModule = typeof getAppCheck === 'function';
  } catch (error) {
    out.appCheckModule = false;
    out.appCheckError = String(error.code || error.message).slice(0, 120);
  }
  try {
    out.requestGuard = typeof require('../lib/request-guard').getClientFingerprint === 'function';
  } catch (error) {
    out.requestGuard = false;
    out.requestGuardError = String(error.code || error.message).slice(0, 120);
  }
  res.status(200).json(out);
};
