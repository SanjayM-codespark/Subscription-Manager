// One signal for "the notifications changed" (one arrived, one was marked read). The top-bar bell and the Notifications page
// both listen, so neither needs to know about the other.
const EVENT = 'rm:notifications';

export const notifyNotificationsChanged = () => window.dispatchEvent(new Event(EVENT));

/** Subscribes; returns the unsubscribe function. */
export function onNotificationsChanged(fn) {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
