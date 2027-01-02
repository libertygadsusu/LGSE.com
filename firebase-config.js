/* ============================================================
   LGSE Firebase Web SDK configuration
   ------------------------------------------------------------
   These values are SAFE to commit. Firebase Web API keys are
   designed to be public — access is controlled by Firebase
   Authentication and your Realtime Database Security Rules, not
   by keeping this key secret. (The same key already appears in
   your public .github/workflows/refresh_members.yml.)

   Set LGSE_FIREBASE_CONFIGURED = true once Email/Password
   sign-in is enabled in the Firebase console (Authentication →
   Sign-in method → Email/Password → Enable). Until then the
   privacy-lock feature shows a clear "not available yet" notice
   and the rest of the site keeps working.
   ============================================================ */
window.LGSE_FIREBASE_CONFIG = {
  apiKey: "AIzaSyBMYPTWzwFBFpuhHo2eqR7AwLyTspdenKU",
  authDomain: "lgse-d2798.firebaseapp.com",
  databaseURL: "https://lgse-d2798-default-rtdb.firebaseio.com",
  projectId: "lgse-d2798",
  storageBucket: "lgse-d2798.appspot.com",
  messagingSenderId: "",
  appId: ""
};
/* Flip to true after you enable Email/Password in Firebase Auth. */
window.LGSE_FIREBASE_CONFIGURED = true;

/* HTTPS Cloudflare Worker URLs for secure SMS delivery (free plan — no
   Firebase Blaze plan needed). The Arkesel API key stays server-side in
   Cloudflare encrypted secrets and never appears in website code.

   Replace YOUR-WORKERS-SUBDOMAIN with the subdomain shown in the
   Cloudflare dashboard (Workers & Pages → lgse-sms → the worker URL,
   e.g. https://lgse-sms.mysite.workers.dev). See CLOUDFLARE-SETUP.md. */
window.LGSE_SMS_FUNCTION_URL = "https://lgse-sms.YOUR-WORKERS-SUBDOMAIN.workers.dev/sendLgseSms";
window.LGSE_SMS_BALANCE_FUNCTION_URL = "https://lgse-sms.YOUR-WORKERS-SUBDOMAIN.workers.dev/getLgseSmsBalance";
