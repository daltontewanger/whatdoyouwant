// Emulator-only wiring of the room callables in rooms/handlers.js. Never deployed:
// it disables App Check and talks to the loopback emulators.
const { createRequire } = require('node:module');
const { PROJECT, assertLocalEnvironment } = require('../support.cjs');
assertLocalEnvironment(process.env);
require('../network-guard.cjs').installHttpGuard();
const fromRooms = createRequire(require.resolve('../../rooms/package.json'));
const { Firestore, Timestamp, FieldValue } = fromRooms('firebase-admin/firestore');
const { initializeApp } = fromRooms('firebase-admin/app');
const { getAuth } = fromRooms('firebase-admin/auth');
const { onCall, HttpsError } = fromRooms('firebase-functions/v2/https');
const { createRoomHandlers, CALLABLES } = require('../../rooms/handlers.js');
const { createHash, createHmac } = require('node:crypto');

const db = new Firestore({ projectId: PROJECT, host: '127.0.0.1:8080', ssl: false });
// FIREBASE_AUTH_EMULATOR_HOST routes Admin Auth to the emulator without credentials.
const auth = getAuth(initializeApp({ projectId: PROJECT }, 'rooms-local'));
const handlers = createRoomHandlers({
  db, FieldValue, Timestamp, HttpsError,
  deleteAuthUser: async uid => {
    await auth.revokeRefreshTokens(uid);
    await auth.deleteUser(uid);
  },
  // The Auth emulator's fake Google sign-in with this address opens the
  // insights page locally.
  insightsOwners: [createHash('sha256').update('owner@example.test').digest('hex')],
  accountCreatedAt: async uid => Date.parse((await auth.getUser(uid)).metadata.creationTime),
  // A fixed, made-up key: emulator data is throwaway.
  usageCarryKey: email => createHmac('sha256', 'emulator-only-carry-key').update(email).digest('hex'),
});
// Live search fails closed without its config; the emulators start with a
// generous one so the app can be tried straight away.
db.doc('config/liveSearch').create({ enabled: true, weeklyCaps: { free: 20 }, monthlyCallStop: 3500 })
  .catch(() => {});
const options = { enforceAppCheck: false, cors: [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/] };

exports.roomsStatus = onCall(options, async () => ({ project: PROJECT, policy: 'rooms' }));
for (const name of CALLABLES) exports[name] = onCall(options, handlers[name]);
