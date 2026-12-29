const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { logger } = require('firebase-functions');

const ARKESEL_API_KEY = defineSecret('ARKESEL_API_KEY');
const ARKESEL_SENDER_ID = defineSecret('ARKESEL_SENDER_ID');
const ARKESEL_SANDBOX = defineSecret('ARKESEL_SANDBOX');

initializeApp({ databaseURL: 'https://lgse-d2798-default-rtdb.firebaseio.com' });
const allowedOrigins = [
  'https://libertygadsusu.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
];

function normalizeGhanaPhone(value) {
  let phone = String(value || '').replace(/[\s().-]/g, '');
  if (/^0\d{9}$/.test(phone)) phone = '+233' + phone.slice(1);
  else if (/^233\d{9}$/.test(phone)) phone = '+' + phone;
  return /^\+233\d{9}$/.test(phone) ? phone : '';
}

exports.sendLgseSms = onRequest({
  region: 'us-central1',
  cors: allowedOrigins,
  maxInstances: 2,
  secrets: [ARKESEL_API_KEY, ARKESEL_SENDER_ID, ARKESEL_SANDBOX]
}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed.' });

  try {
    const origin = req.get('origin');
    if (origin && !allowedOrigins.includes(origin)) return res.status(403).json({ success: false, message: 'This website origin is not allowed.' });

    const authorization = String(req.get('authorization') || '');
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ success: false, message: 'Sign in again before sending SMS.' });
    const decoded = await getAuth().verifyIdToken(match[1]);
    const roleSnapshot = await getDatabase().ref(`users/${decoded.uid}/role`).get();
    if (String(roleSnapshot.val() || '').toLowerCase() !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only registered LGSE administrators can send SMS.' });
    }

    const body = req.body || {};
    const message = String(body.message || '').trim();
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    if (!message || message.length > 1000) return res.status(400).json({ success: false, message: 'Message must contain 1 to 1,000 characters.' });
    if (!rawRecipients.length || rawRecipients.length > 100) return res.status(400).json({ success: false, message: 'Send to between 1 and 100 recipients per request.' });

    const normalizedRecipients = rawRecipients.map(normalizeGhanaPhone);
    if (normalizedRecipients.some(phone => !phone)) return res.status(400).json({ success: false, message: 'One or more phone numbers are invalid. Check the recipient list and try again.' });
    // Multiple members may share a household phone; send once to each distinct number.
    const recipients = [...new Set(normalizedRecipients)];

    // Keep a conservative per-admin daily recipient ceiling to limit accidental bulk sends.
    const dateKey = new Date().toISOString().slice(0, 10);
    const usageRef = getDatabase().ref(`sms_limits/${decoded.uid}/${dateKey}`);
    const usageResult = await usageRef.transaction(current => {
      const next = Number(current || 0) + recipients.length;
      return next <= 300 ? next : undefined;
    });
    if (!usageResult.committed) return res.status(429).json({ success: false, message: 'Daily SMS safety limit reached for this admin account.' });

    const apiKey = ARKESEL_API_KEY.value();
    const sender = ARKESEL_SENDER_ID.value().trim();
    const sandbox = String(ARKESEL_SANDBOX.value() || 'true').toLowerCase() === 'true';
    if (!apiKey || !sender) return res.status(503).json({ success: false, message: 'Arkesel secrets are not configured on the server.' });
    if (sender.length > 11) return res.status(400).json({ success: false, message: 'The configured Arkesel sender ID must be no longer than 11 characters.' });

    const providerResponse = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ sender, message, recipients, ...(sandbox ? { sandbox: true } : {}) }),
      signal: AbortSignal.timeout(25000)
    });
    const providerData = await providerResponse.json().catch(() => ({}));
    if (!providerResponse.ok || String(providerData.status || '').toLowerCase() !== 'success') {
      logger.warn('Arkesel rejected SMS request', { httpStatus: providerResponse.status, adminUid: decoded.uid });
      return res.status(502).json({ success: false, message: providerData.message || `Arkesel request failed (HTTP ${providerResponse.status}).` });
    }

    const providerIds = [];
    const responseData = providerData.data;
    if (Array.isArray(responseData)) responseData.forEach(item => { if (item && item.id) providerIds.push(String(item.id)); });
    else if (responseData && responseData.id) providerIds.push(String(responseData.id));

    await getDatabase().ref('sms_logs').push({
      created_at: Date.now(),
      admin_uid: decoded.uid,
      admin_email: decoded.email || '',
      sender,
      recipient_count: recipients.length,
      message,
      provider_message_ids: providerIds,
      status: sandbox ? 'sandbox_accepted' : 'accepted_by_gateway'
    });

    return res.status(200).json({ success: true, recipientCount: recipients.length, sandbox, providerMessageIds: providerIds });
  } catch (error) {
    logger.error('LGSE SMS function error', { message: error && error.message ? error.message : 'unknown' });
    const status = error && error.code === 'auth/id-token-expired' ? 401 : 500;
    return res.status(status).json({ success: false, message: status === 401 ? 'Your session expired. Sign in again.' : 'The SMS service could not complete the request. Check the function logs.' });
  }
});
