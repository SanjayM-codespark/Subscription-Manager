// Browser (web) push registration through Firebase Cloud Messaging.
// Configure with VITE_FIREBASE_* variables in frontend/.env (see frontend/.env.example).
const cfg = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};
const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;

export const webPushConfigured = () => Object.values(cfg).every(Boolean) && !!vapidKey;

/** 'unconfigured' | 'unsupported' | 'denied' | 'default' | 'granted' */
export function webPushState() {
  if (!webPushConfigured()) return 'unconfigured';
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

/** Asks for permission, registers the service worker and returns this browser's FCM token. */
export async function requestWebPushToken() {
  const state = webPushState();
  if (state === 'unconfigured') throw new Error('Browser push is not configured. Add the VITE_FIREBASE_* values to frontend/.env.');
  if (state === 'unsupported') throw new Error('This browser does not support push notifications (HTTPS or localhost is required).');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notification permission was not granted. Allow notifications for this site in the browser settings.');

  const { initializeApp, getApps } = await import('@firebase/app');
  const { getMessaging, getToken, isSupported } = await import('@firebase/messaging');
  if (!(await isSupported())) throw new Error('This browser does not support Firebase push messaging.');
  const app = getApps()[0] ?? initializeApp(cfg);
  const swUrl = `/firebase-messaging-sw.js?${new URLSearchParams(cfg)}`;
  const registration = await navigator.serviceWorker.register(swUrl);
  await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(app), { vapidKey, serviceWorkerRegistration: registration });
  if (!token) throw new Error('Firebase did not return a token. Check the VAPID key and the Firebase web app settings.');
  return token;
}

/**
 * While the tab is open and focused, FCM delivers messages to the page instead of showing a system
 * notification. This listener shows one (and lets the caller show an in-app message).
 * Returns an unsubscribe function; does nothing unless permission was already granted.
 */
export async function listenForegroundPush(onMessageReceived) {
  if (webPushState() !== 'granted') return () => {};
  const { initializeApp, getApps } = await import('@firebase/app');
  const { getMessaging, onMessage, isSupported } = await import('@firebase/messaging');
  if (!(await isSupported())) return () => {};
  const app = getApps()[0] ?? initializeApp(cfg);
  const registration = await navigator.serviceWorker.getRegistration('/firebase-messaging-sw.js')
    ?? await navigator.serviceWorker.register(`/firebase-messaging-sw.js?${new URLSearchParams(cfg)}`);
  return onMessage(getMessaging(app), (payload) => {
    const { title = 'Renewal Manager', body = '' } = payload.notification ?? {};
    registration.showNotification(title, { body, data: { url: payload.data?.url } }).catch(() => {});
    onMessageReceived?.({ title, body });
  });
}
