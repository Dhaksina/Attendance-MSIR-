import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, Auth } from 'firebase/auth';
import { getFirestore, initializeFirestore, connectFirestoreEmulator, Firestore } from 'firebase/firestore';
import { getStorage, connectStorageEmulator, FirebaseStorage } from 'firebase/storage';
import { getAnalytics, isSupported, Analytics } from 'firebase/analytics';

export interface FirebaseConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  measurementId?: string;
}

export function resolveFirebaseClientConfig(
  env: Record<string, string | undefined> = import.meta.env as Record<string, string | undefined>
): FirebaseConfig | null {
  const apiKey = (env.VITE_FIREBASE_API_KEY || '').trim();
  const projectId = (env.VITE_FIREBASE_PROJECT_ID || '').trim();
  if (!apiKey || !projectId) {
    return null;
  }

  return {
    apiKey,
    projectId,
    authDomain: (env.VITE_FIREBASE_AUTH_DOMAIN || '').trim() || undefined,
    storageBucket: (env.VITE_FIREBASE_STORAGE_BUCKET || '').trim() || undefined,
    messagingSenderId: (env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim() || undefined,
    appId: (env.VITE_FIREBASE_APP_ID || '').trim() || undefined,
    measurementId: (env.VITE_FIREBASE_MEASUREMENT_ID || '').trim() || undefined,
  };
}

// Security: Purge any legacy localStorage DB overrides so users cannot redirect DB endpoints
try {
  if (typeof window !== 'undefined') {
    localStorage.removeItem('msir_firebase_config');
    localStorage.removeItem('msir_supabase_config');
    localStorage.removeItem('msir_active_db_provider');
  }
} catch {}

let firebaseAppInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let firestoreInstance: Firestore | null = null;
let storageInstance: FirebaseStorage | null = null;
let analyticsInstance: Analytics | null = null;
let authEmulatorConnected = false;
let firestoreEmulatorConnected = false;
let storageEmulatorConnected = false;
let missingConfigWarned = false;

const isEmulatorsEnabled = (): boolean => {
  return import.meta.env.VITE_USE_FIREBASE_EMULATORS === 'true';
};

export const getFirebaseApp = (): FirebaseApp | null => {
  if (firebaseAppInstance) return firebaseAppInstance;
  const config = resolveFirebaseClientConfig();
  if (!config) {
    if (!missingConfigWarned) {
      missingConfigWarned = true;
      console.error(
        'Firebase client configuration is missing. Set VITE_FIREBASE_API_KEY and VITE_FIREBASE_PROJECT_ID.'
      );
    }
    return null;
  }

  try {
    const existingApps = getApps();
    firebaseAppInstance = existingApps.length > 0 ? existingApps[0] : initializeApp(config);

    if (typeof window !== 'undefined' && !isEmulatorsEnabled()) {
      isSupported()
        .then((supported) => {
          if (supported && firebaseAppInstance && !analyticsInstance) {
            analyticsInstance = getAnalytics(firebaseAppInstance);
          }
        })
        .catch(() => {});
    }
    return firebaseAppInstance;
  } catch (err) {
    console.error('Failed to initialize Firebase App:', err);
    return null;
  }
};

export const getFirebaseAuth = (): Auth | null => {
  if (authInstance) return authInstance;
  const app = getFirebaseApp();
  if (!app) return null;
  authInstance = getAuth(app);
  if (isEmulatorsEnabled() && !authEmulatorConnected) {
    try {
      const authHost = (import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099').replace(/^https?:\/\//, '');
      connectAuthEmulator(authInstance, `http://${authHost}`, { disableWarnings: true });
      authEmulatorConnected = true;
    } catch {}
  }
  return authInstance;
};

export const getFirestoreDb = (): Firestore | null => {
  if (firestoreInstance) return firestoreInstance;
  const app = getFirebaseApp();
  if (!app) return null;
  try {
    try {
      firestoreInstance = initializeFirestore(app, {
        experimentalAutoDetectLongPolling: true,
      });
    } catch {
      firestoreInstance = getFirestore(app);
    }
    if (isEmulatorsEnabled() && !firestoreEmulatorConnected) {
      try {
        const [fsHost, fsPort] = (import.meta.env.VITE_FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
        connectFirestoreEmulator(firestoreInstance, fsHost || '127.0.0.1', Number(fsPort || 8080));
        firestoreEmulatorConnected = true;
      } catch {}
    }
    return firestoreInstance;
  } catch (err) {
    console.error('Failed to initialize Firestore:', err);
    return null;
  }
};

export const getFirebaseStorage = (): FirebaseStorage | null => {
  if (storageInstance) return storageInstance;
  const app = getFirebaseApp();
  if (!app) return null;
  try {
    storageInstance = getStorage(app);
    if (isEmulatorsEnabled() && !storageEmulatorConnected) {
      try {
        const [stHost, stPort] = (import.meta.env.VITE_FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199').replace(/^https?:\/\//, '').split(':');
        connectStorageEmulator(storageInstance, stHost || '127.0.0.1', Number(stPort || 9199));
        storageEmulatorConnected = true;
      } catch {}
    }
    return storageInstance;
  } catch (err) {
    console.warn('Firebase Storage initialization notice:', err);
    return null;
  }
};

export const isFirebaseConfigured = (): boolean => getFirebaseApp() !== null;
