/* ============================================================
   LGSE Firebase Web SDK configuration
   ------------------------------------------------------------
   These values are SAFE to commit. Firebase Web API keys are
   designed to be public — access is controlled by Firebase
   Authentication and your Realtime Database Security Rules, not
   by keeping this key secret. (The same key already appears in
   your public .github/workflows/refresh_members.yml.)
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
window.LGSE_FIREBASE_CONFIGURED = true;

/* HTTPS Cloudflare Worker URLs for secure SMS delivery (free plan —
   no Firebase Blaze plan needed). The Arkesel API key stays server-side
   in Cloudflare encrypted secrets and never appears in website code.
   Worker: lgse-sms on the libertygadsusuenterprise Cloudflare account. */
window.LGSE_SMS_FUNCTION_URL = "https://lgse-sms.libertygadsusuenterprise.workers.dev/sendLgseSms";
window.LGSE_SMS_BALANCE_FUNCTION_URL = "https://lgse-sms.libertygadsusuenterprise.workers.dev/getLgseSmsBalance";
