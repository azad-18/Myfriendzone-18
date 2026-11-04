import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  getDocFromServer,
  Firestore,
} from 'firebase/firestore';
import appletConfig from '../firebase-applet-config.json';

/**
 * Security Rule: Do NOT hardcode any API keys in source code.
 * Loads Firebase keys from process.env.NEXT_PUBLIC_FIREBASE_* (for Next.js)
 * with runtime fallback to the provisioned firebase-applet-config.json in AI Studio.
 */
const env = (typeof process !== 'undefined' && process.env ? process.env : {}) as Record<string, string | undefined>;

const firebaseConfig = {
  apiKey: env.NEXT_PUBLIC_FIREBASE_API_KEY || appletConfig.apiKey,
  authDomain: env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || appletConfig.authDomain,
  projectId: env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || appletConfig.projectId,
  storageBucket: env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || appletConfig.storageBucket,
  messagingSenderId: env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || appletConfig.messagingSenderId,
  appId: env.NEXT_PUBLIC_FIREBASE_APP_ID || appletConfig.appId,
};

const databaseId = env.NEXT_PUBLIC_FIREBASE_DATABASE_ID || appletConfig.firestoreDatabaseId;

function getJwtExpirationMs(token?: string | null): number | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const decoded = JSON.parse(atob(padded));
    if (decoded && typeof decoded.exp === 'number') {
      return decoded.exp * 1000;
    }
  } catch {
    // ignore malformed token
  }
  return null;
}

function guardUserTokenManager(user: any, authInstance: any) {
  const sts = user?.stsTokenManager;
  if (!sts || sts.__mfzGuarded) return;
  sts.__mfzGuarded = true;

  if (typeof sts.getToken === 'function') {
    const origStsGetToken = sts.getToken.bind(sts);
    sts.getToken = async (authArg: any, forceRefresh?: boolean): Promise<string | null> => {
      const currentToken: string | undefined = sts.accessToken;
      const expMs = getJwtExpirationMs(currentToken);

      if (currentToken && expMs && expMs > Date.now() + 20_000 && !forceRefresh) {
        return currentToken;
      }

      if (!currentToken || !expMs || expMs <= Date.now() + 20_000) {
        try {
          await authInstance.signOut();
        } catch {
          // ignore signOut errors
        }
        return null;
      }

      try {
        return await origStsGetToken(authArg, forceRefresh);
      } catch {
        if (currentToken && expMs > Date.now() + 20_000) {
          return currentToken;
        }
        try {
          await authInstance.signOut();
        } catch {
          // ignore signOut errors
        }
        return null;
      }
    };
  }
}

export const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

if (typeof window !== 'undefined') {
  // Disable proactive background refresh timers so Firebase Auth does not hit securetoken.googleapis.com early
  (auth as any)._startProactiveRefresh = () => {};

  if (typeof (auth as any).directlySetCurrentUser === 'function' && !(auth as any).__mfzDirectSetWrapped) {
    (auth as any).__mfzDirectSetWrapped = true;
    const origDirectSet = (auth as any).directlySetCurrentUser.bind(auth);
    (auth as any).directlySetCurrentUser = async (user: any) => {
      if (user) {
        const token = user?.stsTokenManager?.accessToken;
        const expMs = getJwtExpirationMs(token);
        if (!token || !expMs || expMs <= Date.now() + 20_000) {
          return await origDirectSet(null);
        }
        guardUserTokenManager(user, auth);
      }
      return await origDirectSet(user);
    };
  }

  if (typeof (auth as any).reloadAndSetCurrentUserOrClear === 'function' && !(auth as any).__mfzReloadWrapped) {
    (auth as any).__mfzReloadWrapped = true;
    const origReload = (auth as any).reloadAndSetCurrentUserOrClear.bind(auth);
    (auth as any).reloadAndSetCurrentUserOrClear = async (user: any) => {
      const token = user?.stsTokenManager?.accessToken;
      const expMs = getJwtExpirationMs(token);
      if (!token || !expMs || expMs <= Date.now() + 20_000) {
        return await (auth as any).directlySetCurrentUser(null);
      }
      guardUserTokenManager(user, auth);
      try {
        return await origReload(user);
      } catch {
        return await (auth as any).directlySetCurrentUser(null);
      }
    };
  }

  // Ensure auth-internal.getToken() never rejects into Firestore's FirebaseAuthCredentialsProvider.
  // If an expired token cannot be refreshed, sign out cleanly and return null so Firestore stays online.
  try {
    const authInternal = (app as any)?._container
      ?.getProvider?.('auth-internal')
      ?.getImmediate?.({ optional: true });
    if (authInternal && typeof authInternal.getToken === 'function' && !authInternal.__mfzWrapped) {
      authInternal.__mfzWrapped = true;
      const rawGetToken = authInternal.getToken.bind(authInternal);
      authInternal.getToken = async (forceRefresh?: boolean) => {
        try {
          const res = await rawGetToken(forceRefresh);
          if (res && res.accessToken) {
            const expMs = getJwtExpirationMs(res.accessToken);
            if (!expMs || expMs <= Date.now() + 15_000) {
              await auth.signOut().catch(() => {});
              return null;
            }
          }
          return res;
        } catch {
          try {
            await auth.signOut();
          } catch {
            // ignore signOut errors
          }
          return null;
        }
      };
    }
  } catch {
    // ignore internal provider lookup errors
  }
}

function createOfflineEnabledFirestore(): Firestore {
  if (typeof window !== 'undefined') {
    try {
      return initializeFirestore(
        app,
        {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
        },
        databaseId
      );
    } catch {
      return getFirestore(app, databaseId);
    }
  }
  return getFirestore(app, databaseId);
}

export const db = createOfflineEnabledFirestore();

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});


export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    if (typeof auth.authStateReady === 'function') {
      await auth.authStateReady();
    }
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline') &&
      typeof navigator !== 'undefined' &&
      navigator.onLine
    ) {
      // Only warn if genuinely unable to reach Firestore while online
      console.warn('Firestore connection is initializing or operating from local cache.');
    }
  }
}

if (typeof window !== 'undefined') {
  testConnection();
}

