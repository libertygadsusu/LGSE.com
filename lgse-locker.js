/* ============================================================
   LGSE Privacy-Lock module  (lgse-locker.js)
   ------------------------------------------------------------
   Lets a member who has already opened their sheet (via the
   name+ID gate) create a private account: their member ID, name
   and phone (already on file) plus an email + password they
   choose. Once created, that member's sheet can ONLY be opened
   on this website by signing in with that email + password —
   typing the member's name + ID will be refused. Admins are
   exempt and can still see every member.

   Implementation:
   - Production: Firebase Authentication (email/password) for the
     account, plus a small /member_lockers/{uid} record and a
     /member_locker_by_member/{memberId} flag in the Realtime
     Database, enforced by Security Rules. Passwords are verified
     by Firebase (server-side) — never stored in the repo.
   - Fallback ("demo"): when Firebase is not configured or the
     SDK did not load, the same API runs against localStorage so
     the site still demonstrates the flow. DEMO IS NOT SECURE —
     it only exists so the page never breaks if Firebase is
     unavailable; the UI always says "demo mode" when active.

   Exposed as window.LGSELocker with an async API.
   ============================================================ */

(function () {
  const DEMO_PREFIX = "lgse_locker_";
  const DEMO_BY_MEMBER = DEMO_PREFIX + "by_member_";   // by_member_{memberId} = locker obj
  const DEMO_BY_EMAIL  = DEMO_PREFIX + "by_email_";    // by_email_{email}    = locker obj
  const DEMO_SESSION   = DEMO_PREFIX + "session";      // email of signed-in user

  let mode = "unavailable";      // 'firebase' | 'demo' | 'unavailable'
  let fbAuth = null, fbDb = null;

  function safeGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(key, val) {
    try { localStorage.setItem(key, val); } catch (e) {}
  }
  function safeRemove(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  /* ---------- init ---------- */
  function init() {
    const cfg = window.LGSE_FIREBASE_CONFIG;
    const configured = window.LGSE_FIREBASE_CONFIGURED === true;
    if (configured && cfg && typeof window.firebase !== "undefined") {
      try {
        if (!window.firebase.apps || !window.firebase.apps.length) {
          window.firebase.initializeApp(cfg);
        }
        fbAuth = window.firebase.auth();
        fbDb = window.firebase.database();
        mode = "firebase";
        return;
      } catch (e) {
        console.warn("[LGSELocker] Firebase init failed, falling back to demo:", e);
      }
    }
    /* Firebase not available → demo mode so the page keeps working.
       The UI shows a "demo mode / not fully configured" banner. */
    mode = "demo";
  }

  /* ---------- shared validators ---------- */
  function validateEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ""));
  }
  function validatePassword(pw) {
    return typeof pw === "string" && pw.length >= 6;
  }

  /* ---------- public API ---------- */
  const API = {
    get mode() { return mode; },
    get available() { return mode !== "unavailable"; },

    /* Does a given member already have a privacy-lock? */
    hasLocker(memberId) {
      const mid = String(memberId);
      if (mode === "firebase") {
        return fbDb.ref("member_locker_by_member/" + mid).once("value")
          .then(s => s.exists())
          .catch(() => false);
      }
      // demo
      return Promise.resolve(safeGet(DEMO_BY_MEMBER + mid) !== null);
    },

    /* Create a privacy-lock for a member. Caller must have already
       verified the member identity via the name+ID gate. */
    createLocker({ memberId, name, phone, email, password }) {
      const mid = String(memberId);
      email = String(email || "").trim().toLowerCase();
      if (!validateEmail(email)) {
        return Promise.reject(new Error("Please enter a valid email address."));
      }
      if (!validatePassword(password)) {
        return Promise.reject(new Error("Password must be at least 6 characters."));
      }
      if (!mid || !name) {
        return Promise.reject(new Error("Missing member identity."));
      }

      if (mode === "firebase") {
        return API.hasLocker(mid).then(exists => {
          if (exists) {
            throw new Error("This member already has a privacy-lock. Sign in with your email and password instead.");
          }
          return fbAuth.createUserWithEmailAndPassword(email, password)
            .then(cred => {
              const uid = cred.user.uid;
              const rec = {
                memberId: mid, name: String(name),
                phone: String(phone || ""), email: email,
                createdAt: Date.now()
              };
              return Promise.all([
                fbDb.ref("member_lockers/" + uid).set(rec),
                fbDb.ref("member_locker_by_member/" + mid).set(uid)
              ]).then(() => rec);
            })
            .catch(err => { throw mapFbError(err); });
        });
      }

      // demo
      return API.hasLocker(mid).then(exists => {
        if (exists) {
          throw new Error("This member already has a privacy-lock.");
        }
        if (safeGet(DEMO_BY_EMAIL + email)) {
          throw new Error("That email is already used by another locker (demo).");
        }
        const rec = {
          memberId: mid, name: String(name),
          phone: String(phone || ""), email: email,
          password: password,  /* DEMO ONLY — never used in firebase mode */
          createdAt: Date.now()
        };
        safeSet(DEMO_BY_MEMBER + mid, JSON.stringify(rec));
        safeSet(DEMO_BY_EMAIL + email, JSON.stringify(rec));
        safeSet(DEMO_SESSION, email);
        return rec;
      });
    },

    /* Sign in with email + password; returns the linked member. */
    signInLocker(email, password) {
      email = String(email || "").trim().toLowerCase();
      if (!validateEmail(email) || !validatePassword(password)) {
        return Promise.reject(new Error("Enter your email and password (password min 6 characters)."));
      }
      if (mode === "firebase") {
        return fbAuth.signInWithEmailAndPassword(email, password)
          .then(cred => fbDb.ref("member_lockers/" + cred.user.uid).once("value"))
          .then(snap => {
            if (!snap.exists()) {
              fbAuth.signOut();
              throw new Error("This account exists but is not linked to a member record. Contact the LGSE office.");
            }
            const rec = snap.val();
            return { memberId: String(rec.memberId), name: rec.name, phone: rec.phone, email: rec.email };
          })
          .catch(err => { throw mapFbError(err); });
      }
      // demo
      const raw = safeGet(DEMO_BY_EMAIL + email);
      if (!raw) return Promise.reject(new Error("No privacy-lock found for that email."));
      const rec = JSON.parse(raw);
      // demo stores password on the record (NOT secure — demo only)
      if (rec.password !== password) {
        return Promise.reject(new Error("Wrong password."));
      }
      safeSet(DEMO_SESSION, email);
      return Promise.resolve({ memberId: String(rec.memberId), name: rec.name, phone: rec.phone, email: rec.email });
    },

    /* Returns the currently signed-in locker member, or null. */
    currentLocker() {
      if (mode === "firebase") {
        const u = fbAuth && fbAuth.currentUser;
        if (!u) return Promise.resolve(null);
        return fbDb.ref("member_lockers/" + u.uid).once("value")
          .then(snap => snap.exists() ? snap.val() : null)
          .catch(() => null);
      }
      const email = safeGet(DEMO_SESSION);
      if (!email) return Promise.resolve(null);
      const raw = safeGet(DEMO_BY_EMAIL + email);
      if (!raw) return Promise.resolve(null);
      const rec = JSON.parse(raw);
      return Promise.resolve({ memberId: String(rec.memberId), name: rec.name, phone: rec.phone, email: rec.email });
    },

    signOut() {
      if (mode === "firebase") {
        return fbAuth.signOut().catch(() => {});
      }
      safeRemove(DEMO_SESSION);
      return Promise.resolve();
    },

    /* Listen for Firebase auth state changes (used to auto-open a
       locked member's sheet when their session is restored). */
    onAuthChange(cb) {
      if (mode === "firebase" && fbAuth) {
        fbAuth.onAuthStateChanged(() => {
          API.currentLocker().then(cb).catch(() => cb(null));
        });
      }
    }
  };

  function mapFbError(err) {
    const code = err && err.code ? err.code : "";
    const map = {
      "auth/operation-not-allowed":
        "Email/Password sign-in is not enabled in Firebase yet. Ask the site owner to enable it (Firebase console → Authentication → Sign-in method).",
      "auth/email-already-in-use":
        "That email is already registered. Sign in with it instead.",
      "auth/invalid-email": "Please enter a valid email address.",
      "auth/weak-password": "Password is too weak — use at least 6 characters.",
      "auth/wrong-password": "Wrong password.",
      "auth/user-not-found": "No account found for that email.",
      "auth/invalid-credential": "Wrong email or password.",
      "auth/too-many-requests": "Too many attempts. Try again in a moment.",
      "auth/network-request-failed": "Network error. Check your connection and try again."
    };
    const msg = map[code] || (err && err.message ? err.message : "Something went wrong. Please try again.");
    const e = new Error(msg);
    e.code = code;
    return e;
  }

  init();
  window.LGSELocker = API;
})();
