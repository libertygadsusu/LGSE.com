const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { logger } = require('firebase-functions');

const ARKESEL_API_KEY = defineSecret('ARKESEL_API_KEY');
const ARKESEL_SENDER_ID = defineSecret('ARKESEL_SENDER_ID');

initializeApp({ databaseURL: 'https://lgse-d2798-default-rtdb.firebaseio.com' });

// Accept secure hosted admin portals plus local development previews. The
// Firebase token and administrator-role check remain required by the handler.
const allowedSmsOrigins = [
  /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i
];

function normalizeGhanaPhone(value) {
  let phone = String(value || '').replace(/[\s().-]/g, '');
  if (/^0\d{9}$/.test(phone)) phone = '+233' + phone.slice(1);
  else if (/^233\d{9}$/.test(phone)) phone = '+' + phone;
  return /^\+233\d{9}$/.test(phone) ? phone : '';
}

async function authorizeAdmin(req, res) {
  const origin = req.get('origin');
  // A deployed HTTPS admin domain may differ from the original GitHub Pages
  // host. CORS is enabled on the function; Firebase ID token verification and
  // the database admin-role check below remain mandatory for every request.
  if (origin && !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    res.status(403).json({ success: false, message: 'The SMS request must come from a secure website.' });
    return null;
  }
  const authorization = String(req.get('authorization') || '');
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ success: false, message: 'Sign in again before using SMS services.' });
    return null;
  }
  try {
    const decoded = await getAuth().verifyIdToken(match[1]);
    const roleSnapshot = await getDatabase().ref(`users/${decoded.uid}/role`).get();
    if (String(roleSnapshot.val() || '').toLowerCase() !== 'admin') {
      res.status(403).json({ success: false, message: 'Only registered LGSE administrators can use SMS services.' });
      return null;
    }
    return decoded;
  } catch (error) {
    res.status(401).json({ success: false, message: 'Your administrator session has expired. Sign in again.' });
    return null;
  }
}

async function readArkeselJson(url) {
  const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { message: text }; }
  return { response, data };
}

function extractBalance(payload) {
  const keys = ['balance', 'main_balance', 'sms_balance', 'credit', 'amount', 'value'];
  for (const key of keys) {
    const value = Number(payload && payload[key]);
    if (payload && payload[key] != null && Number.isFinite(value) && value >= 0) return value;
  }
  const nested = payload && payload.data;
  if (nested && !Array.isArray(nested)) {
    for (const key of keys) {
      const value = Number(nested[key]);
      if (nested[key] != null && Number.isFinite(value) && value >= 0) return value;
    }
  }
  if (Array.isArray(nested) && nested.length) return extractBalance(nested[0]);
  const messageNumber = Number(String(payload && payload.message || '').trim());
  return Number.isFinite(messageNumber) && messageNumber >= 0 ? messageNumber : null;
}

exports.sendLgseSms = onRequest({
  region: 'us-central1',
  cors: allowedSmsOrigins,
  maxInstances: 2,
  timeoutSeconds: 120,
  secrets: [ARKESEL_API_KEY, ARKESEL_SENDER_ID]
}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed.' });
  try {
    const decoded = await authorizeAdmin(req, res);
    if (!decoded) return;

    const body = req.body || {};
    const message = String(body.message || '').trim();
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    if (!message || message.length > 1000) return res.status(400).json({ success: false, message: 'Message must contain 1 to 1,000 characters.' });
    if (!rawRecipients.length || rawRecipients.length > 100) return res.status(400).json({ success: false, message: 'Send to between 1 and 100 recipients per request.' });

    const normalizedRecipients = rawRecipients.map(normalizeGhanaPhone);
    if (normalizedRecipients.some(phone => !phone)) return res.status(400).json({ success: false, message: 'One or more phone numbers are invalid. Check the recipient list and try again.' });
    const recipients = [...new Set(normalizedRecipients)];

    const apiKey = ARKESEL_API_KEY.value().trim();
    const sender = ARKESEL_SENDER_ID.value().trim();
    if (!apiKey || !sender) return res.status(503).json({ success: false, message: 'Arkesel secrets are not configured on the Firebase server.' });
    if (sender.length > 11) return res.status(400).json({ success: false, message: 'The configured Arkesel sender ID must be no longer than 11 characters.' });

    const dateKey = new Date().toISOString().slice(0, 10);
    const usageRef = getDatabase().ref(`sms_limits/${decoded.uid}/${dateKey}`);
    const reservation = await usageRef.transaction(current => {
      const next = Number(current || 0) + recipients.length;
      return next <= 300 ? next : undefined;
    });
    if (!reservation.committed) return res.status(429).json({ success: false, message: 'Daily SMS safety limit reached for this admin account.' });

    let accepted = 0;
    const providerMessages = [];
    const batchSize = 5;
    for (let offset = 0; offset < recipients.length; offset += batchSize) {
      const batch = recipients.slice(offset, offset + batchSize);
      const results = await Promise.all(batch.map(async phone => {
        try {
          const query = new URLSearchParams({
            action: 'send-sms',
            api_key: apiKey,
            to: phone,
            from: sender,
            sms: message,
            response: 'json'
          });
          const { response, data } = await readArkeselJson(`https://sms.arkesel.com/sms/api?${query.toString()}`);
          const code = String(data && data.code || '').toLowerCase();
          const providerMessage = String(data && data.message || '').toLowerCase();
          const wasAccepted = response.ok && (code === 'ok' || providerMessage.includes('success'));
          if (!wasAccepted) {
            logger.warn('Arkesel rejected an LGSE SMS recipient', {
              adminUid: decoded.uid,
              phoneSuffix: phone.slice(-4),
              httpStatus: response.status,
              providerCode: code,
              providerMessage: String(data && data.message || '').slice(0, 160)
            });
          }
          return {
            accepted: wasAccepted,
            messageId: wasAccepted ? String(data && (data.message_id || data.id) || '') : ''
          };
        } catch (error) {
          logger.warn('Arkesel request failed for an LGSE SMS recipient', {
            adminUid: decoded.uid,
            phoneSuffix: phone.slice(-4),
            message: String(error && error.message || 'request failed').slice(0, 160)
          });
          return { accepted: false, messageId: '' };
        }
      }));
      accepted += results.filter(result => result.accepted).length;
      providerMessages.push(...results.map(result => result.messageId).filter(Boolean));
    }

    // Keep the daily limit aligned with messages accepted by the gateway.
    const unusedReservation = recipients.length - accepted;
    if (unusedReservation > 0) {
      await usageRef.transaction(current => Math.max(0, Number(current || 0) - unusedReservation));
    }

    await getDatabase().ref('sms_logs').push({
      created_at: Date.now(),
      admin_uid: decoded.uid,
      admin_email: decoded.email || '',
      sender,
      recipient_count: accepted,
      requested_recipient_count: recipients.length,
      message,
      provider_message_ids: providerMessages.filter(Boolean),
      status: accepted === recipients.length ? 'accepted_by_gateway' : accepted > 0 ? 'partially_accepted_by_gateway' : 'rejected_by_gateway'
    });

    if (accepted !== recipients.length) {
      return res.status(502).json({
        success: false,
        message: `Arkesel accepted ${accepted} of ${recipients.length} SMS messages. Check the sender ID, account credit and Arkesel response before trying again.`,
        recipientCount: accepted,
        requestedCount: recipients.length
      });
    }
    return res.status(200).json({ success: true, recipientCount: accepted, sandbox: false });
  } catch (error) {
    logger.error('LGSE SMS delivery function error', { message: error && error.message ? error.message : 'unknown' });
    return res.status(500).json({ success: false, message: 'The SMS service could not complete the request. Check Firebase function logs and Arkesel account status.' });
  }
});

exports.getLgseSmsBalance = onRequest({
  region: 'us-central1',
  cors: allowedSmsOrigins,
  maxInstances: 2,
  secrets: [ARKESEL_API_KEY]
}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed.' });
  try {
    const decoded = await authorizeAdmin(req, res);
    if (!decoded) return;
    const apiKey = ARKESEL_API_KEY.value().trim();
    if (!apiKey) return res.status(503).json({ success: false, message: 'Arkesel API secret is not configured on the Firebase server.' });
    const query = new URLSearchParams({ action: 'check-balance', api_key: apiKey, response: 'json' });
    const { response, data } = await readArkeselJson(`https://sms.arkesel.com/sms/api?${query.toString()}`);
    const balance = extractBalance(data);
    if (!response.ok || balance == null) {
      logger.warn('Arkesel SMS balance could not be read', { adminUid: decoded.uid, httpStatus: response.status });
      return res.status(502).json({ success: false, message: 'Could not read the Arkesel balance. Check the API key and Arkesel account.' });
    }
    return res.status(200).json({ success: true, balance });
  } catch (error) {
    logger.error('LGSE SMS balance function error', { message: error && error.message ? error.message : 'unknown' });
    return res.status(500).json({ success: false, message: 'The SMS balance service is unavailable. Check Firebase function logs.' });
  }
});
