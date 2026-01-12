// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";          // Admin uses email/password sign-in
import { initializeFirestore, enableIndexedDbPersistence, setLogLevel } from "firebase/firestore"; // Configure networking to reduce aborted listens
import { disableNetwork } from "firebase/firestore";
import { getStorage } from "firebase/storage";

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyA6wsyaJYZH5sig8yxjOUDmlyF4UkFrwK0",
  authDomain: "coffee-ko.firebaseapp.com",
  projectId: "coffee-ko",
  storageBucket: "coffee-ko.appspot.com", // Fixed storage bucket URL
  messagingSenderId: "564049202484",
  appId: "1:564049202484:web:cbcdd082c1d00b3366e961",
  measurementId: "G-XC742W3YEW"
};

// Allow local override of Firebase config to match the mobile app if needed
let activeConfig = firebaseConfig;
try {
  const override = localStorage.getItem("firebaseConfigOverride");
  if (override) {
    const parsed = JSON.parse(override);
    if (parsed && parsed.projectId && parsed.apiKey) {
      activeConfig = { ...firebaseConfig, ...parsed };
      console.info("Using Firebase config override from localStorage.");
    }
  }
} catch (_) {}

// Initialize Firebase
const app = initializeApp(activeConfig);

// Initialize Auth and Firestore (auto-detect long polling; enable fetch streams)
export const auth = getAuth(app);
export const db = initializeFirestore(app, {
  // Force long polling to avoid WebChannel aborts on some networks/proxies
  experimentalForceLongPolling: true,
  // Disable fetch streams to reduce ERR_ABORTED noise during HMR/auth resubscribe
  useFetchStreams: false,
});

// Reduce SDK console noise to errors only
setLogLevel('error');

// Initialize Storage for image uploads
export const storage = getStorage(app);

// Feature flag: allow disabling Firestore real-time listeners in dev to avoid Listen aborts
let realtimeEnabled = true;
try {
  const envFlag = String(import.meta.env?.VITE_DISABLE_FIRESTORE_LISTEN || '').trim().toLowerCase();
  const lsFlag = String(localStorage.getItem('disableFirestoreListen') || '').trim().toLowerCase();
  if (envFlag === 'true' || lsFlag === 'true') realtimeEnabled = false;
} catch (_) {}

export const REALTIME_ENABLED = realtimeEnabled;

try {
  console.info("Realtime listeners enabled:", REALTIME_ENABLED);
} catch (_) {}

// If realtime is disabled, cut Firestore network to avoid Listen channel churn
try {
  if (!REALTIME_ENABLED) {
    disableNetwork(db).catch(() => {});
  }
} catch (_) {}

// Enable offline persistence (optional but helpful)
try {
  enableIndexedDbPersistence(db)
    .catch((err) => {
      if (err.code === 'failed-precondition') {
        console.log('Persistence failed: Multiple tabs open');
      } else if (err.code === 'unimplemented') {
        console.log('Persistence not available in this browser');
      }
    });
} catch (error) {
  console.log('Error enabling persistence:', error);
}

// Debug: log which Firebase project we are connected to (helps when multiple apps exist)
try {
  const opts = app.options || {};
  console.info(
    "Firebase connected:",
    {
      projectId: opts.projectId,
      authDomain: opts.authDomain,
      appId: opts.appId,
    }
  );
} catch (_) {}

// NOTE: Anonymous sign-in is disabled for the web admin to avoid interfering with admin login flow.
// If your public site needs anonymous auth for reads, enable it there but keep the admin panel email/password only.
