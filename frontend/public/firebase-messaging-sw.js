/* Receives push messages while the app is closed or in the background.
   The Firebase web config is passed in the registration URL query (a service worker cannot read Vite env). */
importScripts('https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging-compat.js');

const cfg = Object.fromEntries(new URL(self.location.href).searchParams);
firebase.initializeApp({
  apiKey: cfg.apiKey,
  projectId: cfg.projectId,
  messagingSenderId: cfg.messagingSenderId,
  appId: cfg.appId,
});
// Messages that carry a `notification` payload are displayed by the browser/SDK automatically,
// and a click opens webpush.fcmOptions.link (set by the server).
firebase.messaging();
