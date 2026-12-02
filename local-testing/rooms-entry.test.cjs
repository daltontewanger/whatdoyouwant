// Checks the deployable rooms entry without contacting any cloud project.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');

const entry = path.join(__dirname, '../rooms/index.js');
const load = env => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(entry)})`], {
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, encoding: 'utf8',
});

test('rooms entry loads only for staging and production', () => {
  for (const env of [{ GCLOUD_PROJECT: 'demo-whatdoyouwant' }, { GCLOUD_PROJECT: 'someone-else' }, {},
    { FIREBASE_CONFIG: JSON.stringify({ projectId: 'demo-whatdoyouwant' }) }]) {
    const result = load(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /deploys only to whatdoyouwant-staging or what-do-you-want-8a404/);
  }
  for (const project of ['whatdoyouwant-staging', 'what-do-you-want-8a404']) {
    assert.equal(load({ GCLOUD_PROJECT: project }).status, 0, project);
  }
});

test('production runs as its own scoped identity, without local origins', () => {
  const script = `const rooms = require(${JSON.stringify(entry)});
    const out = {};
    for (const [name, fn] of Object.entries(rooms)) {
      const e = fn.__endpoint;
      out[name] = { account: e.serviceAccountEmail, max: e.maxInstances, secrets: (e.secretEnvironmentVariables ?? []).map(s => s.key) };
    }
    console.log(JSON.stringify(out));`;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GCLOUD_PROJECT: 'what-do-you-want-8a404' } });
  assert.equal(result.status, 0, result.stderr);
  const endpoints = JSON.parse(result.stdout.trim().split(/\r?\n/).pop());
  for (const [name, endpoint] of Object.entries(endpoints)) {
    assert.equal(endpoint.account, 'rooms-runtime@what-do-you-want-8a404.iam.gserviceaccount.com', name);
  }
  assert.equal(endpoints.joinRoom.max, 5);
  assert.equal(endpoints.setNickname.max, 2);
  assert.equal(endpoints.countEvent.max, 3);
  assert.ok(endpoints.cleanUpIdleGuests, 'production keeps the weekly guest cleanup');
  assert.deepEqual(endpoints.startRoom.secrets, ['HERE_API_KEY', 'USAGE_CARRY_KEY']);
  assert.deepEqual(endpoints.deleteAccount.secrets, ['USAGE_CARRY_KEY']);
  assert.deepEqual(endpoints.joinRoom.secrets, []);
  const source = require('node:fs').readFileSync(entry, 'utf8');
  const production = source.slice(source.indexOf("'what-do-you-want-8a404': {"));
  const productionSettings = production.slice(0, production.indexOf('},'));
  assert.ok(!productionSettings.includes('localhost'), 'no local origins in production');
  // Replay protection is a runtime option, so it doesn't show in the endpoint manifest.
  assert.match(source, /const SEARCH_OPTIONS = \{ secrets: \[hereKey, usageCarryKey\], consumeAppCheckToken: true \};/);
  assert.match(source, /SEARCHING\.includes\(name\) \? \{ \.\.\.settingsFor, \.\.\.SEARCH_OPTIONS \}/);
  // Network limits refuse in both projects (checked against Cloud Run's request logs).
  assert.match(productionSettings, /networkLimits: 'enforce'/);
  const staging = source.slice(source.indexOf("'whatdoyouwant-staging': {"));
  assert.match(staging.slice(0, staging.indexOf('},')), /networkLimits: 'enforce'/);
});

test('every staging callable runs as the scoped identity and requires App Check', async () => {
  process.env.GCLOUD_PROJECT = 'whatdoyouwant-staging';
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const rooms = require(entry);
  const { CALLABLES } = require('../rooms/handlers.js');
  // Staging leaves out the weekly guest cleanup to stay within three scheduled jobs.
  assert.deepEqual(Object.keys(rooms).sort(), [...CALLABLES, 'sweepRooms', 'pauseLiveSearchOnBudget'].sort());
  const budget = rooms.pauseLiveSearchOnBudget.__endpoint;
  assert.equal(budget.eventTrigger.eventFilters.topic, 'live-search-budget');
  assert.equal(budget.serviceAccountEmail, 'rooms-runtime@whatdoyouwant-staging.iam.gserviceaccount.com');
  const sweep = rooms.sweepRooms.__endpoint;
  assert.equal(sweep.serviceAccountEmail, 'rooms-runtime@whatdoyouwant-staging.iam.gserviceaccount.com');
  assert.equal(sweep.scheduleTrigger.schedule, 'every 15 minutes');
  assert.equal(sweep.maxInstances, 1);
  for (const name of CALLABLES) {
    const endpoint = rooms[name].__endpoint;
    assert.equal(endpoint.serviceAccountEmail, 'rooms-runtime@whatdoyouwant-staging.iam.gserviceaccount.com', name);
    assert.deepEqual(endpoint.region, ['us-central1'], name);
    assert.ok(endpoint.callableTrigger, name);
    const limited = { reportClientError: 2, checkEmailDomain: 2, countEvent: 3, insightsReport: 1,
      revokeMember: 2, rotateJoinCode: 2, deleteAccount: 2, setNoTimer: 2, setNickname: 2, reportPlace: 2,
      saveOwnList: 2, saveMyPlaces: 2 };
    assert.equal(endpoint.maxInstances, limited[name] ?? 5, name);
    // Only the two callables that search may read the HERE key; they and the
    // two that read or write carried-over usage get its hashing key.
    const secrets = (endpoint.secretEnvironmentVariables ?? []).map(secret => secret.key);
    const expected = ['startRoom', 'createQuickPick'].includes(name) ? ['HERE_API_KEY', 'USAGE_CARRY_KEY']
      : ['liveSearchStatus', 'deleteAccount'].includes(name) ? ['USAGE_CARRY_KEY'] : [];
    assert.deepEqual(secrets, expected, name);
  }
  const express = createRequire(require.resolve('../rooms/package.json'))('express');
  const app = express();
  app.use(express.json());
  app.post('/', rooms.joinRoom);
  const server = require('node:http').createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // A missing sign-in also yields 401, but from the handler ("Sign in first.").
  // The framework's own App Check refusal happens before the handler runs.
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { joinCode: 'ABCDEF' } }),
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.message, 'Unauthenticated');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('idle guests and never-verified email accounts are removed; real and active accounts are kept', async () => {
  const { createGuestCleanup } = require('../rooms/cleanup.js');
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse('2026-10-03T00:00:00Z');
  const at = days => new Date(now - days * day).toUTCString();
  const users = [
    { uid: 'old-guest', providerData: [], metadata: { creationTime: at(90), lastRefreshTime: at(45) } },
    { uid: 'fresh-guest', providerData: [], metadata: { creationTime: at(90), lastRefreshTime: at(2) } },
    { uid: 'new-guest', providerData: [], metadata: { creationTime: at(1) } },
    { uid: 'old-email', providerData: [{ providerId: 'password' }], emailVerified: true, metadata: { lastRefreshTime: at(400) } },
    { uid: 'stale-unverified', providerData: [{ providerId: 'password' }], emailVerified: false, metadata: { creationTime: at(60), lastSignInTime: at(40) } },
    { uid: 'recent-unverified', providerData: [{ providerId: 'password' }], emailVerified: false, metadata: { creationTime: at(3) } },
    { uid: 'old-google', providerData: [{ providerId: 'google.com' }], metadata: { lastSignInTime: at(400) } },
    { uid: 'never-refreshed-guest', providerData: [], metadata: { creationTime: at(31) } },
  ];
  const deleted = [];
  const logs = [];
  const auth = {
    // Two pages, to cover pagination.
    listUsers: async (max, token) => token
      ? { users: users.slice(3) }
      : { users: users.slice(0, 3), pageToken: 'next' },
    deleteUsers: async uids => { deleted.push(...uids); return { successCount: uids.length, failureCount: 0 }; },
  };
  const result = await createGuestCleanup({ auth, now: () => now, log: entry => logs.push(entry) })();
  assert.deepEqual(deleted, ['old-guest', 'stale-unverified', 'never-refreshed-guest']);
  assert.deepEqual(result, { scanned: 8, deleted: 3, unverified: 1, failed: 0 });
  assert.deepEqual(logs, [{ event: 'idle_guests_removed', scanned: 8, deleted: 3, unverified: 1, failed: 0, idleDays: 30 }]);
  assert.ok(!JSON.stringify(logs).includes('guest"'), 'no UIDs are logged');
});

