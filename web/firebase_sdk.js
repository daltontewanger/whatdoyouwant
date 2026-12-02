// Loads the Firebase JS SDK before the app starts, so the Firebase plugins
// find it already on the page. Left to themselves they add an inline script
// per service, which the app's Content-Security-Policy blocks. The files are
// the same ones the plugins would fetch, fetched alongside the app's own code
// instead of after it. The build writes in the SDK version the plugins expect.
const version = '__FIREBASE_JS_SDK_VERSION__';

async function loadFirebase() {
  // A local `flutter run` serves this file as is; the plugins then load the
  // SDK themselves, which is fine without the hosting headers.
  if (version.startsWith('__')) return;
  const base = `https://www.gstatic.com/firebasejs/${version}/`;
  // Everything else imports firebase-app.js, so it goes first: loading them
  // all at once trips a Safari module bug the plugins also work around.
  const core = await import(`${base}firebase-app.js`);
  const [auth, appCheck, firestore, functions] = await Promise.all([
    import(`${base}firebase-auth.js`),
    import(`${base}firebase-app-check.js`),
    import(`${base}firebase-firestore-pipelines.js`),
    import(`${base}firebase-functions.js`),
  ]);
  window.firebase_auth = auth;
  window.firebase_app_check = appCheck;
  window.firebase_firestore = firestore;
  window.firebase_functions = functions;
  // Set last: the plugins take firebase_core as the sign that all of it is
  // here.
  window.firebase_core = core;
}

try {
  await loadFirebase();
} catch (error) {
  // Start anyway; the app shows its own message when Firebase can't load.
  console.warn('Firebase SDK did not load', error);
} finally {
  const loader = document.createElement('script');
  loader.src = 'flutter_bootstrap.js';
  document.body.append(loader);
}
