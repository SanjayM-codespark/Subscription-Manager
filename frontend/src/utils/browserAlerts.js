// Browser alerts without any outside service. The signed-in app asks our own API for new alerts every
// few seconds and shows them with the browser's built-in Notification API. They appear while Subscription Manager
// is open in any tab of this browser (also in the background); email covers the times it is closed.
import { notifications as notifApi } from '../api/index.js';

const KEY = 'rm.deviceKey';
const POLL_MS = 30000;
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ }},
};

/** 'unsupported' | 'denied' | 'default' | 'granted' */
export function alertState() {
  return typeof window === 'undefined' || !('Notification' in window) ? 'unsupported' : Notification.permission;
}

/** A random id for this browser; the server only stores it to know a browser is registered. */
export function deviceKey() {
  let k = store.get(KEY);
  if (!k || k.length < 20) { k = crypto.randomUUID().replaceAll('-', ''); store.set(KEY, k); }
  return k;
}

/** Asks the browser for permission and returns this browser's key for registration. */
export async function requestAlertPermission() {
  if (alertState() === 'unsupported') throw new Error('This browser does not support notifications.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notification permission was not granted. Allow notifications for this site in the browser settings.');
  return deviceKey();
}

/**
 * Polls for new alerts and shows each one. Starts from "now" the first time so old alerts are never replayed;
 * after that the cursor is kept per user, so alerts released while the app was closed show up on the next visit.
 * `onAlert` also receives every alert (used for an in-app message). Returns a stop function.
 */
export function startAlerts(userId, onAlert, navigate) {
  if (alertState() !== 'granted') return () => {};
  const cursorKey = `rm.alertCursor.${userId}`;
  let stopped = false;
  let busy = false;
  const poll = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const saved = store.get(cursorKey);
      const res = await notifApi.alerts(saved === null ? undefined : Number(saved));
      if (stopped) return;
      store.set(cursorKey, String(res.cursor));
      for (const a of res.items) {
        const n = new Notification(a.title, { body: a.body, tag: a.id });
        n.onclick = () => { window.focus(); if (a.link) navigate(`/app${a.link}`); n.close(); };
        onAlert?.(a);
      }
    } catch { /* offline or signed out: try again next time */ } finally { busy = false; }
  };
  poll();
  const timer = setInterval(poll, POLL_MS);
  const onVisible = () => { if (document.visibilityState === 'visible') poll(); };
  document.addEventListener('visibilitychange', onVisible);
  return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
}
