/*
 * SpeakUp platform layer – shared by the website and the Android app.
 *
 *   Google sign-in   Firebase Authentication (web: Google popup, Android: native Google account picker)
 *   Cloud data       Cloud Firestore, private per user at data/users/{uid}/...
 *                    (works offline too – changes sync when you're back online)
 *   AI               Gemini through Firebase AI Logic (Gemini Developer API, no-cost tier) –
 *                    the SAME AI on web and phone, no API key in the app
 *   Voice            web: browser speech APIs; Android: native plugins from native.js
 *
 * The app talks to all of this through window.claude.use(name) – the same interface
 * the claude.ai version uses – plus window.SpeakupAuth for the sign-in screen.
 * Bundled into www/platform.js by `npm run build:web` (esbuild).
 */
import { initializeApp } from 'firebase/app';
import {
  getAuth, initializeAuth, indexedDBLocalPersistence, browserPopupRedirectResolver,
  GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult,
  signInWithCredential, onAuthStateChanged, signOut
} from 'firebase/auth';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, getDoc, getDocs, setDoc, deleteDoc
} from 'firebase/firestore';
import { getAI, getGenerativeModel, GoogleAIBackend } from 'firebase/ai';

const C = window.Capacitor;
const NATIVE = !!(C && C.isNativePlatform && C.isNativePlatform());
const cfg = window.FIREBASE_CONFIG || {};
const configured = !!(cfg.apiKey && cfg.projectId && !String(cfg.apiKey).includes('PASTE'));

let resolveReady;
const ready = new Promise(r => { resolveReady = r; });
const Auth = window.SpeakupAuth = {
  configured, native: NATIVE, state: 'loading', user: null, ready,
  signIn: async () => { throw new Error('Firebase is not configured yet'); },
  signOut: async () => {}
};

let app, auth, fs, ai;
if (!configured) {
  Auth.state = 'unconfigured';
  resolveReady('unconfigured');
} else {
  app = initializeApp(cfg);
  // In the Android WebView the popup/redirect helpers can hang, so use plain IndexedDB persistence there.
  auth = NATIVE ? initializeAuth(app, { persistence: indexedDBLocalPersistence })
                : initializeAuth(app, { persistence: indexedDBLocalPersistence, popupRedirectResolver: browserPopupRedirectResolver });
  fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  ai = getAI(app, { backend: new GoogleAIBackend() });

  if (!NATIVE) getRedirectResult(auth).catch(e => console.warn('redirect', e));

  let first = true;
  onAuthStateChanged(auth, u => {
    Auth.user = u ? { uid: u.uid, name: u.displayName || '', email: u.email || '', photo: u.photoURL || '' } : null;
    Auth.state = u ? 'signedin' : 'signedout';
    if (first) { first = false; resolveReady(Auth.state); }
  });

  Auth.signIn = async () => {
    if (NATIVE) {
      const FA = C.registerPlugin('FirebaseAuthentication');
      const res = await FA.signInWithGoogle({ skipNativeAuth: true });
      const idToken = res && res.credential && res.credential.idToken;
      if (!idToken) throw new Error('Google did not return a sign-in token. Check the SHA-1 and google-services.json setup.');
      await signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
    } else {
      const p = new GoogleAuthProvider();
      p.setCustomParameters({ prompt: 'select_account' });
      try { await signInWithPopup(auth, p); }
      catch (e) {
        if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) await signInWithRedirect(auth, p);
        else throw e;
      }
    }
  };
  Auth.signOut = async () => {
    if (NATIVE) { try { await C.registerPlugin('FirebaseAuthentication').signOut(); } catch (e) {} }
    await signOut(auth);
  };
}

/* ---------- db: same shape the app already uses ---------- */
const clean = o => JSON.parse(JSON.stringify(o, (k, v) => (v === undefined ? null : v)));
const wrap = s => ({ exists: s.exists(), data: () => s.data(), metadata: { fromCache: s.metadata.fromCache } });
const dbApi = {
  collection: path => ({
    doc: id => ({
      get: async () => wrap(await getDoc(doc(fs, path, id))),
      set: o => setDoc(doc(fs, path, id), clean(o)),
      delete: () => deleteDoc(doc(fs, path, id))
    }),
    get: async () => {
      const q = await getDocs(collection(fs, path));
      return { docs: q.docs.map(wrap), metadata: { fromCache: q.metadata.fromCache } };
    }
  })
};

/* ---------- AI: Gemini via Firebase AI Logic ---------- */
const MODELS = ['gemini-flash-latest', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash'];
function chosenModel() {
  try { return (JSON.parse(localStorage.getItem('speakup_v1') || '{}').settings || {}).aiModel || ''; } catch (e) { return ''; }
}
let workingModel = null;
async function sample(input) {
  if (!ai) throw { code: 'unavailable' };
  const msgs = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
  const contents = msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content) }] }));
  const pref = chosenModel();
  const list = [...new Set([pref, workingModel, ...MODELS].filter(Boolean))];
  let lastErr, rateErr;
  for (const name of list) {
    try {
      const model = getGenerativeModel(ai, { model: name, generationConfig: { temperature: 0.7 } });
      const r = await model.generateContent({ contents });
      const text = r.response.text();
      workingModel = name;
      return { text, truncated: false, model: name };
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      if (/\b404\b|not found|not supported|is not available/i.test(msg)) continue; // try the next model name
      if (/\b429\b|\b503\b|quota|exhausted|rate[ _-]?limit|too many requests|overloaded|unavailable|high demand/i.test(msg)) { rateErr = msg; continue; }
      if (/app.?check/i.test(msg)) throw { code: 'api', message: 'Firebase App Check is blocking AI. In Firebase console → App Check → APIs, set "Firebase AI Logic" to Unenforced.' };
      if (/network|failed to fetch|offline/i.test(msg)) throw { code: 'offline', message: msg };
      throw { code: 'api', message: msg };
    }
  }
    if (rateErr) throw { code: 'api', message: 'Model busy or quota reached: ' + rateErr.slice(0, 300) };
    throw { code: 'api', message: 'No Gemini model available: ' + ((lastErr && lastErr.message) || '') };
}

/* ---------- Voice on the web (Android uses native.js) ---------- */
function webDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  let rec = null, onP = null, onF = null, onS = null;
  return {
    onPartial: f => { onP = f; }, onFinal: f => { onF = f; }, onState: f => { onS = f; },
    start: () => new Promise((res, rej) => {
      rec = new SR();
      rec.lang = 'en-US'; rec.continuous = true; rec.interimResults = true;
      rec.onstart = () => { onS && onS({ state: 'listening' }); res(); };
      rec.onresult = ev => {
        let interim = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const r = ev.results[i];
          if (r.isFinal) onF && onF({ text: r[0].transcript.trim() });
          else interim += r[0].transcript;
        }
        if (interim && onP) onP({ text: interim.trim() });
      };
      rec.onerror = e => { if (e.error === 'not-allowed') rej({ code: 'not_granted' }); };
      rec.onend = () => { onS && onS({ state: 'idle', reason: 'stopped' }); };
      try { rec.start(); } catch (e) { rej(e); }
    }),
    stop: async () => { try { rec && rec.stop(); } catch (e) {} }
  };
}

const nativeCaps = window.SpeakupNativeCaps || {};
const dictation = nativeCaps.dictation || webDictation();
const tts = nativeCaps.tts || null; // null → the app uses the browser's speechSynthesis

window.claude = {
  use: async name => {
    if (name === 'sample') return configured ? sample : null;
    if (name === 'tts') return tts;
    if (name === 'dictation') return dictation;
    if (name === 'db' || name === 'user') {
      const st = await ready;
      if (st !== 'signedin') return null;
      if (name === 'db') return dbApi;
      return { id: async () => auth.currentUser.uid };
    }
    return null;
  }
};
