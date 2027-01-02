/* ============================================================
   LGSE SMS relay — Cloudflare Worker (FREE plan, no credit card)
   ============================================================

   Replaces the Firebase Cloud Function (which required the paid
   Blaze plan). Runs on the Cloudflare Workers free plan:
   100,000 requests per day — an SMS blast to all members is ONE
   request. The Arkesel API key never appears in website code;
   it is stored as an encrypted Cloudflare Worker secret.

   Endpoints (POST, JSON body, "Authorization: Bearer <Firebase ID token>"):
     /send   (alias: /sendLgseSms)        body: { recipients: [...], message: "..." }
     /balance (alias: /getLgseSmsBalance)  body: {}

   How the admin check works without a paid backend:
     1. The worker decodes the caller's Firebase ID token to get
        the uid (this alone proves nothing).
     2. It then asks the Realtime Database for that admin's own
        profile using the SAME token: GET /users/<uid>.json?auth=<token>.
        The database itself verifies the token signature and expiry
        (an invalid, expired or forged token is rejected with 401),
        and the security rules only allow reading your own profile.
     3. If the profile says role == "admin", the request continues.
     The worker therefore never needs the Firebase Admin SDK, a
     service account, or a paid plan to authenticate callers.

   Required secrets (Workers dashboard → Settings → Variables and
   Secrets → Add → Type "Secret", or `wrangler secret put`):
     ARKESEL_API_KEY     the API key from the Arkesel dashboard
     ARKESEL_SENDER_ID   e.g. LIBERTYSUSU (max 11 characters)

   Optional variable (Type "Text") — only if the Firebase project
   ever changes:
     LGSE_DB_URL   default: https://lgse-d2798-default-rtdb.firebaseio.com

   Deploy (no CLI needed):
     Cloudflare dashboard → Compute (Workers) → Create → paste this
     file → Deploy. Then add the two secrets above and redeploy.
   ============================================================ */

const DEFAULT_DB_URL = 'https://lgse-d2798-default-rtdb.firebaseio.com';
const ARKESEL_ENDPOINT = 'https://sms.arkesel.com/sms/api';

// Same origin policy as the original Firebase function: any secure
// (https) website origin plus local development previews. The Bearer
// token + admin-role check below remain mandatory for every request.
const SECURE_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

// Free-plan safeguards: Cloudflare Workers allow 50 subrequests per
// request and 6 simultaneous open connections. One Arkesel call can
// carry several comma-separated recipients, so a 100-recipient blast
// needs only 5 Arkesel calls (chunks of 20), comfortably within both
// limits.
const RECIPIENTS_PER_ARKESEL_CALL = 20;

// Same limits the Firebase function enforced.
const MAX_RECIPIENTS_PER_REQUEST = 100;
const DAILY_RECIPIENT_LIMIT = 300;

function dbUrl(env) {
  return String(env.LGSE_DB_URL || DEFAULT_DB_URL).replace(/\/+$/, '');
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store'
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function jsonReply(payload, status, origin) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' }
  });
}

function normalizeGhanaPhone(value) {
  let phone = String(value || '').replace(/[\s().-]/g, '');
  if (/^0\d{9}$/.test(phone)) phone = '+233' + phone.slice(1);
  else if (/^233\d{9}$/.test(phone)) phone = '+' + phone;
  return /^\+233\d{9}$/.test(phone) ? phone : '';
}

function timeoutSignal(ms) {
  try { return AbortSignal.timeout(ms); } catch (_) { return undefined; }
}

async function readArkeselJson(url) {
  const response = await fetch(url, { method: 'GET', signal: timeoutSignal(20000) });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { message: text }; }
  return { response, data };
}

// Same balance parsing as the Firebase function: Arkesel has returned
// both flat objects ({balance: 708, user: ...}) and nested ones
// ({code:"ok", message:"0.5", data:{balance:0.5}}).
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

// Decode the Firebase ID token payload to learn the caller's uid and
// email. NOTE: this is NOT signature verification — the Realtime
// Database performs the real verification in authorizeAdmin() below.
function decodeIdTokenPayload(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const payload = JSON.parse(json);
    return payload && payload.sub ? payload : null;
  } catch (_) {
    return null;
  }
}

/* Verify the caller and require the admin role.
   Returns { ok: true, uid, email, token } or { ok: false, status, message }. */
async function authorizeAdmin(request, env) {
  const authorization = String(request.headers.get('authorization') || '');
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { ok: false, status: 401, message: 'Sign in again before using SMS services.' };
  }
  const token = match[1];
  const payload = decodeIdTokenPayload(token);
  if (!payload) {
    return { ok: false, status: 401, message: 'Your administrator session has expired. Sign in again.' };
  }
  // The database verifies the token signature and expiry itself and
  // only returns the profile when the token is genuine and belongs
  // to this uid (see database.rules.json: users/$uid).
  const profileUrl = `${dbUrl(env)}/users/${encodeURIComponent(payload.sub)}.json?auth=${encodeURIComponent(token)}`;
  let response;
  try {
    response = await fetch(profileUrl, { headers: { Accept: 'application/json' }, signal: timeoutSignal(15000) });
  } catch (_) {
    return { ok: false, status: 500, message: 'Could not reach the LGSE database to verify your account. Try again in a moment.' };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 401, message: 'Your administrator session has expired. Sign in again.' };
  }
  if (!response.ok) {
    return { ok: false, status: 500, message: 'Could not read your LGSE account details. Try again in a moment.' };
  }
  const profile = await response.json().catch(() => null);
  if (!profile || String(profile.role || '').toLowerCase() !== 'admin') {
    return { ok: false, status: 403, message: 'Only registered LGSE administrators can use SMS services.' };
  }
  return { ok: true, uid: String(payload.sub), email: String(payload.email || ''), token };
}

/* --- Daily-limit helpers (Realtime Database, same path as before).
   Writes use the signed-in admin's own token; database.rules.json
   was updated to allow each signed-in user to read and update only
   their own sms_limits/<uid>/<date> counter. Best-effort: if the
   database cannot be reached the send still proceeds — the limit is
   a safety cap against accidental mass sends, not a billing control. */

async function readDailyCount(env, auth, dateKey) {
  const url = `${dbUrl(env)}/sms_limits/${encodeURIComponent(auth.uid)}/${dateKey}.json?auth=${encodeURIComponent(auth.token)}`;
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: timeoutSignal(15000) });
    if (!response.ok) return null;
    const value = await response.json();
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  } catch (_) {
    return null;
  }
}

async function writeDailyCount(env, auth, dateKey, count) {
  const url = `${dbUrl(env)}/sms_limits/${encodeURIComponent(auth.uid)}/${dateKey}.json?auth=${encodeURIComponent(auth.token)}`;
  try {
    await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(count),
      signal: timeoutSignal(15000)
    });
  } catch (_) {
    console.warn('Could not update the daily SMS counter in the database.');
  }
}

/* --- SMS history log (same shape the admin workspace reads from
   /sms_logs). Written with the admin's own token; only verified
   administrators have write permission under the updated rules. */

async function writeSmsLog(env, auth, entry) {
  const url = `${dbUrl(env)}/sms_logs.json?auth=${encodeURIComponent(auth.token)}`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
      signal: timeoutSignal(15000)
    });
  } catch (_) {
    console.warn('Could not write the SMS history log entry.');
  }
}

/* --- POST /send (alias /sendLgseSms) --- */
async function handleSend(request, env, origin) {
  const auth = await authorizeAdmin(request, env);
  if (!auth.ok) return jsonReply({ success: false, message: auth.message }, auth.status, origin);

  const body = await request.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
  if (!message || message.length > 1000) return jsonReply({ success: false, message: 'Message must contain 1 to 1,000 characters.' }, 400, origin);
  if (!rawRecipients.length || rawRecipients.length > MAX_RECIPIENTS_PER_REQUEST) {
    return jsonReply({ success: false, message: `Send to between 1 and ${MAX_RECIPIENTS_PER_REQUEST} recipients per request.` }, 400, origin);
  }

  const normalizedRecipients = rawRecipients.map(normalizeGhanaPhone);
  if (normalizedRecipients.some(phone => !phone)) {
    return jsonReply({ success: false, message: 'One or more phone numbers are invalid. Check the recipient list and try again.' }, 400, origin);
  }
  const recipients = [...new Set(normalizedRecipients)];

  const apiKey = String(env.ARKESEL_API_KEY || '').trim();
  const sender = String(env.ARKESEL_SENDER_ID || '').trim();
  if (!apiKey || !sender) {
    return jsonReply({ success: false, message: 'Arkesel secrets are not configured on the Cloudflare worker. Open the worker settings and set ARKESEL_API_KEY and ARKESEL_SENDER_ID.' }, 503, origin);
  }
  if (sender.length > 11) {
    return jsonReply({ success: false, message: 'The configured Arkesel sender ID must be no longer than 11 characters.' }, 400, origin);
  }

  const dateKey = new Date().toISOString().slice(0, 10);
  const usedToday = await readDailyCount(env, auth, dateKey);
  if (usedToday != null && usedToday + recipients.length > DAILY_RECIPIENT_LIMIT) {
    return jsonReply({ success: false, message: 'Daily SMS safety limit reached for this admin account.' }, 429, origin);
  }

  // Send in chunks of comma-separated recipients. Each chunk is one
  // Arkesel request; with the 100-recipient cap this is at most 5
  // simultaneous requests (Cloudflare allows 6 open connections).
  const chunks = [];
  for (let offset = 0; offset < recipients.length; offset += RECIPIENTS_PER_ARKESEL_CALL) {
    chunks.push(recipients.slice(offset, offset + RECIPIENTS_PER_ARKESEL_CALL));
  }
  const results = await Promise.all(chunks.map(async chunk => {
    try {
      const query = new URLSearchParams({
        action: 'send-sms',
        api_key: apiKey,
        to: chunk.join(','),
        from: sender,
        sms: message,
        response: 'json'
      });
      const { response, data } = await readArkeselJson(`${ARKESEL_ENDPOINT}?${query.toString()}`);
      const code = String(data && data.code || '').toLowerCase();
      const providerMessage = String(data && data.message || '').toLowerCase();
      const wasAccepted = response.ok && (code === 'ok' || providerMessage.includes('success'));
      if (!wasAccepted) {
        console.warn('Arkesel rejected an LGSE SMS batch', {
          adminUid: auth.uid,
          batchSize: chunk.length,
          httpStatus: response.status,
          providerCode: code,
          providerMessage: String(data && data.message || '').slice(0, 160)
        });
      }
      return { accepted: wasAccepted ? chunk.length : 0, messageId: wasAccepted ? String(data && (data.message_id || data.id) || '') : '' };
    } catch (error) {
      console.warn('Arkesel request failed for an LGSE SMS batch', {
        adminUid: auth.uid,
        batchSize: chunk.length,
        message: String(error && error.message || 'request failed').slice(0, 160)
      });
      return { accepted: 0, messageId: '' };
    }
  }));

  const accepted = results.reduce((sum, result) => sum + result.accepted, 0);
  const providerMessages = results.map(result => result.messageId).filter(Boolean);

  // Keep the daily counter aligned with messages Arkesel accepted.
  if (accepted > 0) {
    await writeDailyCount(env, auth, dateKey, (usedToday == null ? 0 : usedToday) + accepted);
  }

  await writeSmsLog(env, auth, {
    created_at: Date.now(),
    admin_uid: auth.uid,
    admin_email: auth.email || '',
    sender,
    recipient_count: accepted,
    requested_recipient_count: recipients.length,
    message,
    provider_message_ids: providerMessages,
    status: accepted === recipients.length ? 'accepted_by_gateway' : accepted > 0 ? 'partially_accepted_by_gateway' : 'rejected_by_gateway'
  });

  if (accepted !== recipients.length) {
    return jsonReply({
      success: false,
      message: `Arkesel accepted ${accepted} of ${recipients.length} SMS messages. Check the sender ID, account credit and Arkesel response before trying again.`,
      recipientCount: accepted,
      requestedCount: recipients.length
    }, 502, origin);
  }
  return jsonReply({ success: true, recipientCount: accepted, sandbox: false }, 200, origin);
}

/* --- POST /balance (alias /getLgseSmsBalance) --- */
async function handleBalance(request, env, origin) {
  const auth = await authorizeAdmin(request, env);
  if (!auth.ok) return jsonReply({ success: false, message: auth.message }, auth.status, origin);

  const apiKey = String(env.ARKESEL_API_KEY || '').trim();
  if (!apiKey) {
    return jsonReply({ success: false, message: 'Arkesel API secret is not configured on the Cloudflare worker. Open the worker settings and set ARKESEL_API_KEY.' }, 503, origin);
  }
  const query = new URLSearchParams({ action: 'check-balance', api_key: apiKey, response: 'json' });
  const { response, data } = await readArkeselJson(`${ARKESEL_ENDPOINT}?${query.toString()}`);
  const balance = extractBalance(data);
  if (!response.ok || balance == null) {
    console.warn('Arkesel SMS balance could not be read', { adminUid: auth.uid, httpStatus: response.status });
    return jsonReply({ success: false, message: 'Could not read the Arkesel balance. Check the API key and Arkesel account.' }, 502, origin);
  }
  return jsonReply({ success: true, balance }, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('origin') || '';
    const originAllowed = !origin || SECURE_ORIGIN.test(origin) || LOCAL_ORIGIN.test(origin);

    // Preflight for the browser (admin.js sends Content-Type + Authorization).
    if (request.method === 'OPTIONS') {
      if (!originAllowed) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (!originAllowed) {
      return jsonReply({ success: false, message: 'The SMS request must come from a secure website.' }, 403, '');
    }

    const path = url.pathname.replace(/\/+$/, '').toLowerCase();
    if (request.method !== 'POST') {
      return jsonReply({ success: false, message: 'Method not allowed.' }, 405, origin);
    }
    if (path === '/send' || path.endsWith('/sendlgsesms')) {
      return handleSend(request, env, origin);
    }
    if (path === '/balance' || path.endsWith('/getlgsesmsbalance')) {
      return handleBalance(request, env, origin);
    }
    return jsonReply({ success: false, message: 'Unknown LGSE SMS service endpoint.' }, 404, origin);
  }
};
