// Deployed room callables for staging and production. Each project's settings
// are listed here; loading for any other project fails, so CLI discovery stops
// before anything reaches a project nobody set up.
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onMessagePublished } = require('firebase-functions/v2/pubsub');
const { defineSecret } = require('firebase-functions/params');
const { createHmac } = require('node:crypto');
const logger = require('firebase-functions/logger');
const { createMailDomainCheck } = require('./email-domain');
const { createRoomHandlers, CALLABLES } = require('./handlers');
const { createGuestCleanup } = require('./cleanup');
const { createBudgetGuard } = require('./budget');
const { createHereProvider, createHereTransport } = require('./search/here-provider');

const PROJECTS = {
  'whatdoyouwant-staging': {
    // Local web clients run against staging with App Check debug tokens.
    origins: ['https://staging.getwhatdoyouwant.app', 'https://whatdoyouwant-staging.web.app',
      'https://whatdoyouwant-staging.firebaseapp.com', /^http:\/\/localhost:\d+$/],
    maxInstances: 5,
    // The billing account's free tier covers three scheduled jobs. Staging's
    // test guests can pile up, so it gives up the weekly cleanup.
    guestCleanup: false,
    // The address these limits use matched Cloud Run's own request logs here.
    networkLimits: 'enforce',
    // The owner's Google address, hashed; only it can read the insights.
    insightsOwners: ['cbd5778632ef765f45bc112979901a494c1ccdd31f270a1f5b09fe48103455cc'],
  },
  'what-do-you-want-8a404': {
    // www and the .com redirect to the main address, so only it calls the backend.
    origins: ['https://getwhatdoyouwant.app', 'https://what-do-you-want-8a404.web.app',
      'https://what-do-you-want-8a404.firebaseapp.com'],
    // Each copy handles 80 calls at once; raise this as real use grows.
    maxInstances: 5,
    guestCleanup: true,
    networkLimits: 'enforce',
    insightsOwners: ['cbd5778632ef765f45bc112979901a494c1ccdd31f270a1f5b09fe48103455cc'],
  },
};
const project = process.env.GCLOUD_PROJECT || JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId;
const settings = PROJECTS[project];
if (!settings) {
  throw new Error(`The rooms codebase deploys only to ${Object.keys(PROJECTS).join(' or ')}; ` +
    `refusing to load for ${project || 'an unknown project'}.`);
}

initializeApp();
const auth = getAuth();
const db = getFirestore();

// Live search runs on HERE behind the weekly cap, the monthly stop and the
// config/liveSearch switch. The key comes from Secret Manager and is read only
// when a search runs, so loading or deploying this file never touches it.
const hereKey = defineSecret('HERE_API_KEY');
let hereTransport;
const provider = createHereProvider({
  transport: call => (hereTransport ??= createHereTransport({ apiKey: hereKey.value() }))(call),
});
// Only these callables can search, so only they can read the key. They also
// take each App Check token only once, so a token lifted from a real browser
// can't be replayed by a script to spend searches.
const SEARCHING = ['startRoom', 'createQuickPick'];
// Keys the hash that carries a deleted account's weekly searches to a new
// account with the same email, so the stored hash can't be matched against a
// list of addresses. Only the callables that read or write that record get it.
const usageCarryKey = defineSecret('USAGE_CARRY_KEY');
const CARRYING = [...SEARCHING, 'liveSearchStatus', 'deleteAccount'];
const SEARCH_OPTIONS = { secrets: [hereKey, usageCarryKey], consumeAppCheckToken: true };
const handlers = createRoomHandlers({
  db, FieldValue, Timestamp, HttpsError, provider,
  deleteAuthUser: async uid => {
    await auth.revokeRefreshTokens(uid);
    await auth.deleteUser(uid);
  },
  log: entry => logger.info(entry),
  // Written as is: logger.error would replace the message with this server's own stack.
  logError: entry => logger.write({ ...entry, severity: 'ERROR' }),
  canReceiveMail: createMailDomainCheck(),
  insightsOwners: settings.insightsOwners,
  accountCreatedAt: async uid => Date.parse((await auth.getUser(uid)).metadata.creationTime),
  networkLimits: settings.networkLimits,
  usageCarryKey: email => createHmac('sha256', usageCarryKey.value()).update(email).digest('hex'),
});

const options = {
  region: 'us-central1',
  // Least-privilege runtime identity instead of the project's default compute account.
  serviceAccount: `rooms-runtime@${project}.iam.gserviceaccount.com`,
  enforceAppCheck: true,
  cors: settings.origins,
  maxInstances: settings.maxInstances,
  timeoutSeconds: 30,
};

// The instance cap is also the ceiling on what a flood of calls can cost. Cheap
// per-caller calls and rarely used actions get a few copies; each handles 80
// calls at once.
const LIMITED = { reportClientError: 2, checkEmailDomain: 2, countEvent: 3, insightsReport: 1,
  revokeMember: 2, rotateJoinCode: 2, deleteAccount: 2, setNoTimer: 2, setNickname: 2, reportPlace: 2,
  saveOwnList: 2, saveMyPlaces: 2 };
for (const name of CALLABLES) {
  const settingsFor = { ...options, ...(LIMITED[name] ? { maxInstances: LIMITED[name] } : {}) };
  exports[name] = onCall(SEARCHING.includes(name) ? { ...settingsFor, ...SEARCH_OPTIONS }
    : CARRYING.includes(name) ? { ...settingsFor, secrets: [usageCarryKey] } : settingsFor, handlers[name]);
}

// Weekly removal of idle guest accounts; at this size weekly is plenty. No App Check or CORS: it runs as the scoped identity, which can manage
// Auth users.
if (settings.guestCleanup) exports.cleanUpIdleGuests = onSchedule({
  schedule: 'every monday 04:00',
  timeZone: 'Etc/UTC',
  region: options.region,
  serviceAccount: options.serviceAccount,
  maxInstances: 1,
  timeoutSeconds: 540,
  retryCount: 0,
}, createGuestCleanup({ auth, log: entry => logger.info(entry) }));

// Closes rooms whose voting time ran out unattended and removes decks soon
// after they are no longer needed.
exports.sweepRooms = onSchedule({
  schedule: 'every 15 minutes',
  timeZone: 'Etc/UTC',
  region: options.region,
  serviceAccount: options.serviceAccount,
  maxInstances: 1,
  timeoutSeconds: 120,
  retryCount: 0,
}, () => handlers.sweep());

// The project's billing budget publishes to this topic; reaching the pause
// point switches live search off until someone turns it back on.
const guardBudget = createBudgetGuard({ db, FieldValue, log: entry => logger.info(entry) });
exports.pauseLiveSearchOnBudget = onMessagePublished({
  topic: 'live-search-budget',
  region: options.region,
  serviceAccount: options.serviceAccount,
  maxInstances: 1,
  timeoutSeconds: 60,
  retry: false,
}, event => guardBudget(event.data.message.json));
