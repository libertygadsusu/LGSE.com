# Free SMS setup on Cloudflare — step by step

This replaces the Firebase Cloud Function for SMS. The Firebase function
needed the paid **Blaze** plan; a **Cloudflare Worker does the same job on
the free plan**: 100,000 requests per day, **no credit card required**. An
SMS blast to every member counts as **one** request, so the free allowance
is far beyond what LGSE needs.

The Arkesel API key stays secret — it lives in Cloudflare's encrypted
secret storage and never appears in the website code, GitHub, or the
member portal.

Total time: about 15 minutes. You will edit text in two browser tabs
(Cloudflare and Firebase) and change one line twice in `firebase-config.js`.

---

## 1. Create the worker

1. Go to **https://dash.cloudflare.com** and sign up (email + password —
   no credit card is asked for).
2. In the left menu choose **Compute (Workers)** → **Create**.
3. Name the worker `lgse-sms` and choose **Create worker**.
4. Click **Edit code**, delete the sample code, and paste the entire
   contents of **`cloudflare/worker.js`** from this repository.
5. Click **Deploy**.
6. Note the worker URL shown on the page — it looks like
   `https://lgse-sml.xxxxx.workers.dev`. Keep it; you need the
   `xxxxx` part (your account's subdomain) in step 4 below.

## 2. Add the Arkesel secrets

1. Still in Cloudflare, open **Workers & Pages → lgse-sms →
   Settings → Variables and Secrets**.
2. Click **Add → Type: Secret** and create these two, exactly with
   these names:

   | Name | Value |
   |---|---|
   | `ARKESEL_API_KEY` | your Arkesel API key (the same one the app uses) |
   | `ARKESEL_SENDER_ID` | `LIBERTYSUSU` |

3. Click **Deploy** (or **Save and deploy**) so the secrets take effect.

Treat the API key like cash: anyone who has it can send SMS with your
credit. Only paste it into this Cloudflare secrets screen — never into
website code, GitHub, or chat messages.

## 3. Publish the updated database rules

The worker records SMS history and daily-limit counters using the signed-in
admin's own credentials, so the Realtime Database rules need two small
additions (already made in `database.rules.json` in this repository):

- `sms_logs` — verified admins may now **write** SMS history (previously
  only the server function could).
- `sms_limits` — each signed-in user may read and update **only their own**
  daily counter.

To publish:

1. Open **https://console.firebase.google.com** → project **lgse-d2798** →
   **Realtime Database → Rules**.
2. Replace the rules with the full contents of `database.rules.json` from
   this repository and click **Publish**.

## 4. Point the website at the worker

Open `firebase-config.js` and replace `YOUR-WORKERS-SUBDOMAIN` in **both**
URLs with the subdomain you noted in step 1, so they read for example:

```js
window.LGSE_SMS_FUNCTION_URL = "https://lgse-sms.yourname.workers.dev/sendLgseSms";
window.LGSE_SMS_BALANCE_FUNCTION_URL = "https://lgse-sms.yourname.workers.dev/getLgseSmsBalance";
```

Commit and push to GitHub so GitHub Pages picks it up (a few minutes).

## 5. Test it

1. Open `admin.html`, sign in as an administrator, and go to the
   **SMS centre**.
2. Click **Refresh balance** — it should show your live Arkesel credit.
3. Send a test message to the office phone before sending to members.

## How the admin check works (no paid backend needed)

Every request to the worker must carry a fresh Firebase sign-in token from
a signed-in administrator. The worker asks the Realtime Database to read
that admin's own profile using that token — the database itself verifies
the token (expired or forged tokens are rejected) and the profile must say
`role: "admin"` before any SMS is sent. This is the same protection the
Firebase function provided, just without the paid plan.

## What is different from the Firebase function

- **Grouped sending.** The worker sends to Arkesel in groups of up to 20
  recipients per request instead of one request per number. Delivery is
  the same; the accepted/rejected count is now per group rather than per
  single number.
- **History and limits written with the admin's own sign-in.** Only
  verified LGSE administrators can write `sms_logs` and their own
  `sms_limits` counter. (Previously these writes were server-only. A
  technically skilled administrator could write those records directly;
  they are business records, not a tamper-proof audit trail.)
- **Free-plan limits.** 100,000 worker requests/day, 50 subrequests per
  request (a full 100-recipient blast uses about 8). Cloudflare shows
  actual usage under Workers → Metrics.

## Optional: deploy from the command line later

`cloudflare/wrangler.toml` is included for anyone who prefers the CLI:

```bash
npm install -g wrangler
wrangler login
wrangler secret put ARKESEL_API_KEY
wrangler secret put ARKESEL_SENDER_ID
wrangler deploy
```

## Rotating the Arkesel key (do this only after reading the note below)

If the key ever leaks, generate a new one in the Arkesel dashboard and
update the `ARKESEL_API_KEY` secret in the worker settings — the website
picks it up immediately, nothing else to change.

**Note about the Godot app:** the Android app still contains the Arkesel
API key (and the Arkesel dashboard email + password) in plain text inside
`AppConfig.gd`. Anyone who installs the app can extract them. Rotating the
key would break the app until it is updated. The clean long-term fix is to
point the app at this same worker (it already signs in to Firebase, so it
can send its token along) and remove the key from the app entirely — ask
for this change whenever you are ready to rebuild the app.
