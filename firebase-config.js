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

/* HTTPS function URL for secure SMS delivery. The API key stays server-side. */
window.LGSE_SMS_FUNCTION_URL = "https://us-central1-lgse-d2798.cloudfunctions.net/sendLgseSms";
window.LGSE_SMS_BALANCE_FUNCTION_URL = "https://us-central1-lgse-d2798.cloudfunctions.net/getLgseSmsBalance";
