import { env } from '../config/env.js';

export class ProviderError extends Error {
  /** permanent errors are never retried; invalidToken additionally deactivates the device */
  constructor(message, { permanent = false, invalidToken = false } = {}) {
    super(message);
    this.permanent = permanent;
    this.invalidToken = invalidToken;
  }
}

const INVALID_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument']);

let messaging;
async function getMessaging() {
  if (messaging) return messaging;
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) throw new ProviderError('FCM is not configured', { permanent: true });
  // firebase-admin >= 12 exposes a modular API (the old `admin.credential` / `admin.messaging()` are gone)
  const { initializeApp, getApps, cert } = await import('firebase-admin/app');
  const { getMessaging } = await import('firebase-admin/messaging');
  const app = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
  messaging = getMessaging(app);
  return messaging;
}

export const pushConfigured = () => !!env.FIREBASE_SERVICE_ACCOUNT_JSON;

/** Sends one FCM message; the token and credentials never leave the server. */
export async function sendPush({ token, title, body, link }) {
  const m = await getMessaging();
  try {
    const id = await m.send({
      token,
      notification: { title, body },
      data: link ? { link, url: `${env.APP_URL}${link}` } : {},
      // clicking a browser notification opens the renewal
      webpush: { fcmOptions: { link: `${env.APP_URL}${link || '/app'}` } },
    });
    return { provider: 'fcm', messageId: id };
  } catch (e) {
    if (INVALID_TOKEN_CODES.has(e.code)) throw new ProviderError(e.message, { permanent: true, invalidToken: true });
    throw new ProviderError(e.message || 'FCM error'); // network/quota/server errors are transient
  }
}
