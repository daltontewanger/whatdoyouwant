const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { PROJECT, assertLocalEnvironment } = require('../support.cjs');
assertLocalEnvironment(process.env);
const fromRooms = createRequire(require.resolve('../../rooms/package.json'));
const { Firestore, Timestamp, FieldValue } = fromRooms('firebase-admin/firestore');
const { HttpsError } = fromRooms('firebase-functions/v2/https');
const { createRoomHandlers } = require('../../rooms/handlers.js');
const { createFakeProvider } = require('../../rooms/search/fake-provider.js');
const { parseSearchRequest } = require('../../rooms/search/request.js');
const { eligiblePool, candidateId } = require('../../rooms/search/deck.js');
const db = new Firestore({ projectId: PROJECT, host: '127.0.0.1:8080', ssl: false });
const documents = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
async function request(url, body, token, method = 'POST') {
  assert.ok(['http://127.0.0.1:9099', 'http://127.0.0.1:8080', 'http://127.0.0.1:5001'].includes(new URL(url).origin));
  const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  return { status: response.status, data: await response.json() };
}
const auth = (action, body) => request(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:${action}?key=demo-api-key`, body);
const call = (name, data, user) => request(`http://127.0.0.1:5001/${PROJECT}/us-central1/${name}`, { data }, user?.token);
async function user(registered = false, verified = false, email = `${randomUUID()}@example.test`) {
  const password = 'fictional-test-password';
  let result = await auth('signUp', { ...(registered ? { email, password } : {}), returnSecureToken: true });
  assert.equal(result.status, 200);
  if (verified) {
    await auth('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: result.data.idToken });
    const codes = await request(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/oobCodes`, undefined, undefined, 'GET');
    const code = codes.data.oobCodes.find(c => c.email === email.toLowerCase() && c.requestType === 'VERIFY_EMAIL').oobCode;
    assert.equal((await auth('update', { oobCode: code })).status, 200);
    result = await auth('signInWithPassword', { email, password, returnSecureToken: true });
  }
  return { uid: result.data.localId, token: result.data.idToken, refreshToken: result.data.refreshToken };
}
// Stands in for an app restart: the persisted refresh token is exchanged for a new ID token.
async function resume(session) {
  const result = await request(`http://127.0.0.1:9099/securetoken.googleapis.com/v1/token?key=demo-api-key`,
    { grant_type: 'refresh_token', refresh_token: session.refreshToken });
  assert.equal(result.status, 200);
  return { uid: result.data.user_id, token: result.data.id_token };
}
// The Functions emulator accepts unsigned tokens, which lets a test present an old sign-in time.
function staleToken(uid, provider = 'password') {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issued = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: uid, user_id: uid, aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`, iat: issued, exp: issued + 3600, auth_time: issued - 3600,
    email_verified: true, firebase: { sign_in_provider: provider } })}.`;
}
async function room(host) {
  const result = await call('createRoom', { requestId: randomUUID() }, host);
  assert.equal(result.status, 200);
  return result.data.result;
}
const join = (joinCode, member) => call('joinRoom', { joinCode }, member);
const reconnect = (roomId, member) => call('joinRoom', { roomId }, member);
const expiryOf = async roomId => (await db.doc(`rooms/${roomId}`).get()).data().expiresAt;
const ballotPath = (roomId, uid, candidate) => `projects/${PROJECT}/databases/(default)/documents/rooms/${roomId}/votes/${uid}/ballot/${candidate}`;
async function vote(roomId, voter, candidate, liked = true, extra = {}) {
  const expiresAt = (await expiryOf(roomId)).toDate().toISOString();
  return request(`${documents}:commit`, { writes: [{ update: { name: ballotPath(roomId, voter.uid, candidate),
    fields: { liked: { booleanValue: liked }, expiresAt: { timestampValue: expiresAt }, ...extra } },
    updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }] }] }, voter.token);
}
const readRoom = (roomId, reader) => request(`${documents}/rooms/${roomId}`, undefined, reader.token, 'GET');
const readMember = (roomId, uid, reader) =>
  request(`${documents}/rooms/${roomId}/members/${uid}`, undefined, reader.token, 'GET');
const readBallot = (roomId, uid, candidate, reader) =>
  request(`${documents}/rooms/${roomId}/votes/${uid}/ballot/${candidate}`, undefined, reader.token, 'GET');
const listBallots = (roomId, uid, reader) =>
  request(`${documents}/rooms/${roomId}/votes/${uid}/ballot`, undefined, reader.token, 'GET');
// A fictional spot; the fake provider places its demo restaurants around it.
const SEARCH = Object.freeze({ origin: { lat: 38.5, lng: -98.5 }, radius: { value: 5, unit: 'mi' }, deckSize: 5 });
const start = (roomId, host, search = SEARCH) => call('startRoom', { roomId, search }, host);
const deckOf = async roomId => {
  const { deckId } = (await db.doc(`rooms/${roomId}`).get()).data();
  return (await db.doc(`restaurantDecks/${deckId}`).get()).data();
};
beforeEach(async () => {
  // The emulator answers 409 while a write from the previous test is still
  // settling (a background lease or refund), so give it a moment and retry.
  let response;
  for (let attempt = 0; attempt < 10; attempt++) {
    response = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
    if (response.status !== 409) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(response.status, 200);
  // Test accounts are minutes old; the new-account allowance has its own tests here and in quota.test.cjs.
  await db.doc('config/liveSearch').set({ enabled: true, weeklyCaps: { free: 20 }, monthlyCallStop: 3500,
    newAccounts: { enabled: false } });
});
after(() => db.terminate());

test('rooms: verified host creates with a short code; guest joins, reads and votes; start is host-only', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const { roomId, joinCode } = await room(host);
  assert.match(roomId, /^[A-F0-9]{24}$/);
  assert.match(joinCode, /^[A-HJKMNP-Z2-9]{6}$/);
  const expiresIn = (await expiryOf(roomId)).toMillis() - Date.now();
  assert.ok(expiresIn > 8.9 * 3600000 && expiresIn <= 9 * 3600000, 'an 8-hour lobby, then an hour to vote');
  assert.equal((await readRoom(roomId, guest)).status, 403);
  // Codes are typed by people, so case, spaces and hyphens are forgiven.
  const typed = `${joinCode.slice(0, 3).toLowerCase()}-${joinCode.slice(3)}`;
  assert.equal((await join(typed, guest)).data.result.roomId, roomId);
  assert.equal((await readRoom(roomId, guest)).status, 200);
  assert.equal((await start(roomId, guest)).status, 403);
  const started = await start(roomId, host);
  assert.equal(started.status, 200); assert.equal(started.data.result.candidateCount, 5);
  const D = (await deckOf(roomId)).candidateIds;
  const deckLife = (await deckOf(roomId)).expiresAt.toMillis() - Date.now();
  assert.ok(deckLife > 59 * 60000 && deckLife <= 60 * 60000, 'a deck lives 30 minutes past the voting window');
  assert.equal(started.data.result.deckId, (await db.doc(`rooms/${roomId}`).get()).data().deckId);
  // The code stops working once voting starts; members reconnect with the room ID.
  assert.equal((await db.doc(`roomCodes/${joinCode}`).get()).exists, false);
  assert.equal((await join(joinCode, outsider)).status, 403);
  assert.equal((await reconnect(roomId, guest)).status, 200);
  assert.equal((await vote(roomId, guest, D[0])).status, 200);
  assert.equal((await vote(roomId, outsider, D[0])).status, 403);
});

test('rooms: the internal room ID reconnects members but never admits new ones', async () => {
  const host = await user(true, true); const stranger = await user();
  const { roomId } = await room(host);
  assert.equal((await reconnect(roomId, stranger)).status, 403);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 1);
});

test('rooms: other members, the host and a switched-in account cannot read private ballots', async () => {
  const host = await user(true, true); const first = await user(); const second = await user();
  const { roomId, joinCode } = await room(host);
  for (const guest of [first, second]) assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  assert.equal((await vote(roomId, first, D[0])).status, 200);
  assert.equal((await readBallot(roomId, first.uid, D[0], first)).status, 200);
  for (const reader of [second, host]) {
    assert.equal((await readBallot(roomId, first.uid, D[0], reader)).status, 403);
    assert.equal((await listBallots(roomId, first.uid, reader)).status, 403);
    assert.equal((await vote(roomId, { uid: first.uid, token: reader.token }, D[1])).status, 403);
  }
  const switched = await user();
  assert.equal((await readRoom(roomId, switched)).status, 403);
  assert.equal((await readBallot(roomId, first.uid, D[0], switched)).status, 403);
  assert.equal((await reconnect(roomId, switched)).status, 403);
});

test('rooms: a restarted or linked session keeps membership, its ballots and the ability to vote', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  assert.equal((await vote(roomId, guest, D[0])).status, 200);
  const restarted = await resume(guest);
  assert.equal(restarted.uid, guest.uid);
  assert.equal((await reconnect(roomId, restarted)).status, 200);
  assert.equal((await readBallot(roomId, guest.uid, D[0], restarted)).status, 200);
  assert.equal((await vote(roomId, restarted, D[0], false)).status, 403);
  assert.equal((await vote(roomId, restarted, D[1], false)).status, 200);
  assert.equal((await start(roomId, await resume(host))).status, 200);
  const email = `${randomUUID()}@example.test`;
  const link = await auth('update', { idToken: restarted.token, email, password: 'fictional-link-password', returnSecureToken: true });
  assert.equal(link.status, 200);
  const linked = await resume({ refreshToken: link.data.refreshToken });
  assert.equal(linked.uid, guest.uid);
  assert.equal((await vote(roomId, linked, D[2])).status, 200);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 2);
  assert.equal((await call('createRoom', { requestId: randomUUID() }, linked)).status, 403);
});

test('rooms: anonymous, unverified and missing identities cannot create; supplied claims are rejected', async () => {
  assert.equal((await call('createRoom', { requestId: randomUUID() })).status, 401);
  for (const actor of [await user(), await user(true)]) {
    assert.equal((await call('createRoom', { requestId: randomUUID() }, actor)).status, 403);
  }
  const host = await user(true, true);
  assert.equal((await call('createRoom', { requestId: randomUUID(), uid: 'victim', emailVerified: true }, host)).status, 400);
  const { roomId } = await room(host);
  assert.equal((await start(roomId, await user(true, true))).status, 403);
});

test('decks: a ZIP code searches around its centre; an unknown one costs nothing and keeps no ZIP', async () => {
  const host = await user(true, true);
  const { roomId } = await room(host);
  const status = async () => (await call('liveSearchStatus', {}, host)).data.result.used;
  const unknown = await start(roomId, host, { ...SEARCH, origin: { zip: '00000' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error.status, 'INVALID_ARGUMENT');
  assert.deepEqual(unknown.data.error.details, { reason: 'unknown-zip' });
  assert.equal((await start(roomId, host, { ...SEARCH, origin: { zip: '6720' } })).data.error.details, undefined);
  assert.equal(await status(), 0, 'nothing was spent');
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().status, 'lobby');

  assert.equal((await start(roomId, host, { ...SEARCH, origin: { zip: '67202' } })).status, 200);
  assert.equal(await status(), 1);
  const deck = await deckOf(roomId);
  assert.ok(deck.candidates.length >= 5 && deck.candidates.every(c => c.distanceMeters <= 8047));
  assert.ok(!JSON.stringify(deck).includes('67202') && !JSON.stringify(deck).includes('"origin"'),
    'neither the ZIP code nor its centre is stored');
});

test('decks: start accepts only the search contract; thin pools store nothing; decks keep no origin', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  for (const data of [{ roomId }, { roomId, search: { ...SEARCH, radiusMeters: 99999 } },
    { roomId, search: { ...SEARCH, radius: { value: 4, unit: 'mi' } } }, { roomId, search: { ...SEARCH, deckSize: 20 } },
    { roomId, search: { ...SEARCH, origin: { lat: 200, lng: 0 } } }, { roomId, search: SEARCH, uid: guest.uid },
    { roomId, search: { ...SEARCH, includedCuisineIds: ['101-000'] } }]) {
    assert.equal((await call('startRoom', data, host)).status, 400, JSON.stringify(data));
  }
  const thin = await start(roomId, host, { ...SEARCH, origin: { lat: 0, lng: 0 } });
  assert.equal(thin.status, 400);
  assert.equal(thin.data.error.status, 'FAILED_PRECONDITION');
  assert.deepEqual(thin.data.error.details, { reason: 'too-few-results', eligible: 0, minimum: 5 });
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().status, 'lobby', 'the host can try again');
  assert.equal((await db.collection('restaurantDecks').get()).size, 0);

  assert.equal((await start(roomId, host, { ...SEARCH, excludedCuisineIds: ['pizza'] })).status, 200);
  const deck = await deckOf(roomId);
  assert.equal(deck.ownerUid, host.uid);
  assert.deepEqual([deck.targetType, deck.targetId, deck.provider, deck.source], ['room', roomId, 'fake', 'provider']);
  assert.deepEqual(deck.filterSummary, { radius: { value: 5, unit: 'mi' }, radiusMeters: 8047, includedCuisineIds: [],
    excludedCuisineIds: ['pizza'], openNowPreferred: false, deckSize: 5 });
  assert.ok(!JSON.stringify(deck).includes('"origin"'), 'the search origin is never stored');
  assert.deepEqual(deck.candidateIds, deck.candidates.map(candidate => candidate.id));
  assert.ok(deck.candidates.every(c => Number.isInteger(c.distanceMeters) && c.distanceMeters <= 8047 &&
    !c.cuisineIds.includes('pizza') && c.chainId === undefined));
  assert.ok(deck.expiresAt.toMillis() < (await expiryOf(roomId)).toMillis(), 'decks go well before their room');
  const deckPath = `${documents}/restaurantDecks/${(await db.doc(`rooms/${roomId}`).get()).data().deckId}`;
  assert.equal((await request(deckPath, undefined, guest.token, 'GET')).status, 200);
  assert.equal((await request(deckPath, undefined, outsider.token, 'GET')).status, 403);
});

test('rooms: concurrent retries preserve one room, one code, one membership and one deck', async () => {
  const host = await user(true, true); const requestId = randomUUID();
  const created = await Promise.all([1, 2].map(() => call('createRoom', { requestId }, host)));
  assert.deepEqual(created.map(r => r.status), [200, 200]);
  assert.deepEqual(created[1].data.result, created[0].data.result);
  const { roomId, joinCode } = created[0].data.result;
  assert.equal((await db.collection('rooms').get()).size, 1);
  assert.equal((await db.collection('roomCodes').get()).size, 1);
  const guest = await user();
  const joins = await Promise.all([1, 2].map(() => join(joinCode, guest)));
  assert.deepEqual(joins.map(r => r.status), [200, 200]);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 2);
  const starts = await Promise.all([1, 2].map(() => start(roomId, host)));
  assert.deepEqual(starts.map(r => r.status), [200, 200]);
  const pointer = ({ candidates, ...rest }) => rest;
  assert.deepEqual(pointer(starts[1].data.result), pointer(starts[0].data.result), 'both answers name the one stored deck');
  const stored = await deckOf(roomId);
  for (const answer of starts.map(r => r.data.result).filter(result => result.candidates)) {
    assert.deepEqual(answer.candidates.map(c => c.id), stored.candidateIds, 'returned cards match the stored deck');
  }
  assert.equal((await db.collection('restaurantDecks').get()).size, 1);
});

test('rooms: join attempts are bounded; revoked and expired memberships cannot reconnect', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  await db.doc(`rooms/${roomId}/members/${guest.uid}`).update({ active: false });
  assert.equal((await join(joinCode, guest)).status, 403);
  await db.doc(`rooms/${roomId}`).update({ expiresAt: Timestamp.fromMillis(0) });
  assert.equal((await reconnect(roomId, host)).status, 403);
  assert.equal((await start(roomId, host)).status, 403);
  const attacker = await user();
  // The join limit counts in one-minute buckets; starting late in a minute would split
  // the attempts across two buckets and the 11th would never be refused.
  const leftInMinute = 60000 - (Date.now() % 60000);
  if (leftInMinute < 20000) await new Promise(resolve => setTimeout(resolve, leftInMinute + 250));
  for (let i = 0; i < 10; i++) assert.equal((await join('ZZZZZZ', attacker)).status, 403);
  assert.equal((await join('ZZZZZZ', attacker)).status, 429);
  assert.equal((await call('joinRoom', { joinCode: 'O0I1L5' }, await user())).status, 400);
});

test('rooms: concurrent new members cannot exceed the room capacity', async () => {
  const host = await user(true, true); const { roomId, joinCode } = await room(host);
  await db.doc(`rooms/${roomId}`).update({ memberCount: 14 });
  const guests = await Promise.all([user(), user()]);
  const results = await Promise.all(guests.map(guest => join(joinCode, guest)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  const full = results.find(r => r.status === 400).data.error;
  assert.deepEqual([full.status, full.details], ['FAILED_PRECONDITION', { reason: 'room-full', capacity: 15 }]);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 15);
  assert.equal((await join('ZZZZZZ', await user())).status, 403, 'a wrong code still reveals nothing');
  const member = guests[results.findIndex(r => r.status === 200)];
  assert.equal((await reconnect(roomId, member)).status, 200, 'members already in can reconnect');
});

test('results: a member can catch up on the room and its deck without the live connection', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  const waiting = (await call('roomResults', { roomId, view: 'room' }, guest)).data.result;
  assert.equal(waiting.status, 'lobby');
  assert.equal(waiting.deck, null);
  assert.equal(waiting.room.creator, host.uid);
  assert.equal((await start(roomId, host)).status, 200);
  const stored = await deckOf(roomId);
  const voting = (await call('roomResults', { roomId, view: 'room' }, guest)).data.result;
  assert.equal(voting.status, 'voting');
  assert.equal(voting.room.deckId, (await db.doc(`rooms/${roomId}`).get()).data().deckId);
  assert.equal(typeof voting.room.votingEndsAt, 'number');
  assert.deepEqual(voting.deck.candidates.map(card => card.id), stored.candidateIds);
  // Looking never tallies or closes, even once everyone has voted.
  for (const member of [host, guest]) {
    for (const candidate of stored.candidateIds) assert.equal((await vote(roomId, member, candidate, false)).status, 200);
  }
  assert.equal((await call('roomResults', { roomId, view: 'room' }, guest)).data.result.status, 'voting');
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().status, 'voting');
  assert.equal((await call('roomResults', { roomId }, guest)).data.result.status, 'closed');
  const closed = (await call('roomResults', { roomId, view: 'room' }, guest)).data.result;
  assert.equal(closed.status, 'closed');
  assert.equal(closed.deck, null);
  assert.equal(closed.results.voters, 2);
  assert.equal((await call('roomResults', { roomId, view: 'room' }, outsider)).status, 403);
  assert.equal((await call('roomResults', { roomId, view: 'everything' }, guest)).status, 400);
});

test('results: the room closes once every member has voted; only totals are shared', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await call('roomResults', { roomId }, guest)).data.result.status, 'lobby');
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  // Host likes the 2nd and 3rd cards; guest likes the 3rd and 4th. The 3rd wins,
  // and the 2nd beats the 4th for backup because it is earlier in the deck.
  const likes = { [host.uid]: [D[1], D[2]], [guest.uid]: [D[2], D[3]] };
  for (const candidate of D) assert.equal((await vote(roomId, host, candidate, likes[host.uid].includes(candidate))).status, 200);
  const pending = await call('roomResults', { roomId }, guest);
  assert.equal(pending.data.result.status, 'voting');
  assert.equal(pending.data.result.results, null);
  assert.equal(pending.data.result.voters, 1);
  for (const candidate of D) assert.equal((await vote(roomId, guest, candidate, likes[guest.uid].includes(candidate))).status, 200);
  assert.equal((await call('roomResults', { roomId }, outsider)).status, 403);
  const final = await call('roomResults', { roomId }, guest);
  assert.equal(final.data.result.status, 'closed');
  const { winnerCard, backupCard, ...totals } = final.data.result.results;
  assert.deepEqual(totals, {
    likes: { [D[0]]: 0, [D[1]]: 1, [D[2]]: 2, [D[3]]: 1, [D[4]]: 0 },
    winner: D[2], backup: D[1], voters: 2,
  });
  const deck = await deckOf(roomId);
  const cardOf = id => deck.candidates.find(candidate => candidate.id === id);
  for (const [card, id] of [[winnerCard, D[2]], [backupCard, D[1]]]) {
    const { id: cardId, name, address, distanceMeters, latitude, longitude, phone, website, foodLabels,
      dietary } = cardOf(id);
    assert.deepEqual(card, { id: cardId, name, address, distanceMeters, latitude, longitude, phone, website,
      foodLabels, dietary },
      'the room keeps just enough of the winner and backup to outlive the deck');
  }
  assert.ok(deck.expiresAt.toMillis() <= Date.now() + 15 * 60000, 'the deck goes about 15 minutes after closing');
  const stored = (await readRoom(roomId, host)).data.fields;
  assert.equal(stored.status.stringValue, 'closed');
  assert.ok(!JSON.stringify(stored).includes(guest.uid), 'results never name voters');
  assert.equal((await readBallot(roomId, guest.uid, D[2], host)).status, 403);
});

test('results: the voting window closes an incomplete room; the host can close early', async () => {
  const host = await user(true, true); const guest = await user();
  const first = await room(host);
  assert.equal((await join(first.joinCode, guest)).status, 200);
  assert.equal((await start(first.roomId, host)).status, 200);
  const D = (await deckOf(first.roomId)).candidateIds;
  assert.equal((await vote(first.roomId, guest, D[4])).status, 200);
  await db.doc(`rooms/${first.roomId}`).update({ votingEndsAt: Timestamp.fromMillis(Date.now() - 1000) });
  const timedOut = await call('roomResults', { roomId: first.roomId }, guest);
  assert.equal(timedOut.data.result.status, 'closed');
  assert.equal(timedOut.data.result.results.winner, D[4]);
  assert.equal((await vote(first.roomId, guest, D[0])).status, 403, 'closed rooms take no ballots');

  const second = await room(host);
  assert.equal((await join(second.joinCode, guest)).status, 200);
  assert.equal((await call('closeRoom', { roomId: second.roomId }, guest)).status, 403);
  const closed = await call('closeRoom', { roomId: second.roomId }, host);
  assert.equal(closed.data.result.status, 'closed');
  assert.equal(closed.data.result.results, null, 'closing before the deck starts has no results');
  assert.equal((await db.doc(`roomCodes/${second.joinCode}`).get()).exists, false);
  assert.equal((await start(second.roomId, host)).data.result.candidateCount, 0);
});

test('sweep: closes rooms whose voting ran out unattended and deletes expired decks', async () => {
  const sweeper = createRoomHandlers({ db, FieldValue, Timestamp, HttpsError, deleteAuthUser: async () => {} });
  const host = await user(true, true); const guest = await user();
  const stale = await room(host);
  const live = await room(host);
  assert.equal((await join(stale.joinCode, guest)).status, 200);
  for (const target of [stale, live]) assert.equal((await start(target.roomId, host)).status, 200);
  const D = (await deckOf(stale.roomId)).candidateIds;
  assert.equal((await vote(stale.roomId, guest, D[3])).status, 200);
  await db.doc(`rooms/${stale.roomId}`).update({ votingEndsAt: Timestamp.fromMillis(Date.now() - 1000) });
  await db.doc('restaurantDecks/old').set({ ownerUid: host.uid, targetType: 'room', targetId: 'GONE',
    candidateIds: [], candidates: [], expiresAt: Timestamp.fromMillis(Date.now() - 1000) });

  const first = await sweeper.sweep();
  assert.deepEqual(first, { roomsClosed: 1, decksDeleted: 1, leasesSettled: 0, detailsDropped: 0 });
  const closed = (await db.doc(`rooms/${stale.roomId}`).get()).data();
  assert.equal(closed.status, 'closed');
  assert.equal(closed.results.winner, D[3]);
  assert.equal(closed.results.winnerCard.id, D[3]);
  assert.equal((await db.doc(`rooms/${live.roomId}`).get()).data().status, 'voting', 'open votes are left alone');
  assert.equal((await db.doc('restaurantDecks/old').get()).exists, false);
  assert.equal((await db.collection('restaurantDecks').get()).size, 2, 'decks still in use are kept');

  const staleDeck = (await db.doc(`rooms/${stale.roomId}`).get()).data().deckId;
  await db.doc(`restaurantDecks/${staleDeck}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  assert.deepEqual(await sweeper.sweep(), { roomsClosed: 0, decksDeleted: 1, leasesSettled: 0, detailsDropped: 0 },
    'repeat runs are harmless');
  assert.equal((await readRoom(stale.roomId, guest)).status, 200, 'the result outlives the deck');
});

test('host controls: revoke removes a member; codes rotate only in the lobby', async () => {
  const host = await user(true, true); const guest = await user(); const late = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await call('revokeMember', { roomId, memberUid: host.uid }, guest)).status, 403);
  assert.equal((await call('revokeMember', { roomId, memberUid: host.uid }, host)).status, 403);
  assert.equal((await call('revokeMember', { roomId, memberUid: guest.uid }, host)).status, 200);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 1);
  assert.equal((await readRoom(roomId, guest)).status, 403);
  assert.equal((await join(joinCode, guest)).status, 403);

  assert.equal((await call('rotateJoinCode', { roomId }, guest)).status, 403);
  const rotated = await call('rotateJoinCode', { roomId }, host);
  assert.equal(rotated.status, 200);
  const fresh = rotated.data.result.joinCode;
  assert.notEqual(fresh, joinCode);
  assert.equal((await join(joinCode, late)).status, 403, 'the old code is dead');
  assert.equal((await join(fresh, late)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  assert.equal((await call('rotateJoinCode', { roomId }, host)).status, 403);
});

test('account deletion removes memberships, ballots, hosted rooms, receipts and the Auth user', async () => {
  const host = await user(true, true); const guest = await user(); const other = await user();
  const hosted = await room(host);
  const voting = await room(host);
  assert.equal((await start(voting.roomId, host)).status, 200);
  const otherHost = await user(true, true);
  const { roomId, joinCode } = await room(otherHost);
  for (const member of [guest, other]) assert.equal((await join(joinCode, member)).status, 200);
  assert.equal((await join(hosted.joinCode, guest)).status, 200);
  assert.equal((await start(roomId, otherHost)).status, 200);
  assert.equal((await vote(roomId, guest, (await deckOf(roomId)).candidateIds[0])).status, 200);

  // Guests can delete without re-entering a password.
  assert.equal((await call('deleteAccount', null, guest)).status, 200);
  assert.equal((await db.doc(`rooms/${roomId}/members/${guest.uid}`).get()).exists, false);
  assert.equal((await db.collection(`rooms/${roomId}/votes/${guest.uid}/ballot`).get()).size, 0);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 2);
  assert.equal(Object.keys((await db.doc(`rooms/${roomId}`).get()).data().roster).length, 2, 'off the roster too');
  assert.equal((await db.doc(`rooms/${hosted.roomId}/members/${guest.uid}`).get()).exists, false);
  assert.equal((await auth('lookup', { idToken: guest.token })).status, 400);
  assert.equal((await readRoom(roomId, other)).status, 200, 'other members are unaffected');

  // Registered accounts must have signed in recently.
  assert.equal((await call('deleteAccount', {}, { token: staleToken(host.uid) })).status, 400);
  assert.equal((await db.doc(`rooms/${hosted.roomId}`).get()).data().status, 'lobby');
  await db.doc(`userSettings/${host.uid}`).set({ unit: 'km', radius: 3 });
  await db.doc(`userLists/${host.uid}`).set({ spots: [{ id: 'a', name: 'Pizza Place' }] });
  await db.doc(`userPlaces/${host.uid}`).set({ favorites: [], never: [], useFavorites: true, useNever: true });
  assert.equal((await call('setNickname', { nickname: 'Dalton' }, host)).status, 200);
  assert.equal((await call('deleteAccount', {}, host)).status, 200);
  assert.equal((await db.doc(`userProfiles/${host.uid}`).get()).exists, false, 'the nickname goes too');
  assert.equal((await db.doc(`userPlaces/${host.uid}`).get()).exists, false, 'favorites and never list go too');
  assert.equal((await db.doc(`userSettings/${host.uid}`).get()).exists, false, 'saved defaults go too');
  assert.equal((await db.doc(`userLists/${host.uid}`).get()).exists, false, 'and the own list');
  const decks = await db.collection('restaurantDecks').get();
  assert.deepEqual(decks.docs.map(deck => deck.data().ownerUid), [otherHost.uid], 'the host decks are gone');
  const closed = (await db.doc(`rooms/${hosted.roomId}`).get()).data();
  assert.equal(closed.status, 'closed');
  assert.ok(closed.expiresAt.toMillis() <= Date.now(), 'hosted rooms expire immediately');
  assert.equal((await db.doc(`roomCodes/${hosted.joinCode}`).get()).exists, false);
  assert.equal((await db.collection('_requests').where('uidHash', '!=', '').get()).docs
    .filter(receipt => receipt.data().roomId === hosted.roomId).length, 0);
  assert.equal((await auth('lookup', { idToken: host.token })).status, 400);
  assert.equal((await call('deleteAccount', {}, { token: staleToken(other.uid, 'anonymous') })).status, 200,
    'guests have no password to re-enter');
});

test('account deletion is safe to repeat after a partial failure', async () => {
  const host = await user(true, true); const guest = await user(); const other = await user();
  const { roomId, joinCode } = await room(host);
  for (const member of [guest, other]) assert.equal((await join(joinCode, member)).status, 200);
  // A deletion that removed the membership and fixed the count, then stopped before the Auth user.
  await db.doc(`rooms/${roomId}/members/${guest.uid}`).delete();
  await db.doc(`rooms/${roomId}`).update({ memberCount: 2 });
  assert.equal((await call('deleteAccount', {}, guest)).status, 200);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 2, 'no second decrement');
  assert.equal((await auth('lookup', { idToken: guest.token })).status, 400);
  // Repeating once everything is gone still reports success.
  assert.equal((await call('deleteAccount', {}, guest)).status, 200);
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().memberCount, 2);
  assert.equal((await readRoom(roomId, other)).status, 200);
});

test('preview status identifies the local room worker', async () => {
  const response = await call('roomsStatus', {});
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.result, { project: PROJECT, policy: 'rooms' });
});

test('email domains: any session may ask about a bare domain; addresses and extra fields are refused', async () => {
  const guest = await user();
  // The emulator wiring accepts every domain, so this checks the contract, not DNS.
  const answer = await call('checkEmailDomain', { domain: 'example.test' }, guest);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.data.result, { deliverable: true });
  assert.equal((await call('checkEmailDomain', { domain: 'pat@example.test' }, guest)).status, 400);
  assert.equal((await call('checkEmailDomain', { domain: 'example.test', email: 'x' }, guest)).status, 400);
  assert.equal((await call('checkEmailDomain', { domain: 'example.test' })).status, 401);
});

test('own lists: verified accounts replace their whole list; each spot is checked', async () => {
  const host = await user(true, true);
  const spots = [{ id: 'a1', name: '  Tony\'s   Pizza ', address: '100 Main St' }, { id: 'b2', name: 'Pho Real', note: 'get the #4' }];
  const saved = await call('saveOwnList', { spots }, host);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.result, { saved: 2 });
  assert.deepEqual((await db.doc(`userLists/${host.uid}`).get()).data().spots,
    [{ id: 'a1', name: 'Tony\'s Pizza', address: '100 Main St' }, { id: 'b2', name: 'Pho Real', note: 'get the #4' }]);
  assert.equal((await call('saveOwnList', { spots: [] }, host)).status, 200, 'an emptied list is saved too');
  assert.deepEqual((await db.doc(`userLists/${host.uid}`).get()).data().spots, []);

  const many = Array.from({ length: 51 }, (_, i) => ({ id: `s${i}`, name: `Spot ${i}` }));
  for (const bad of [
    { spots: many },
    { spots: [{ id: 'a', name: '   ' }] },
    { spots: [{ id: 'a', name: 'x'.repeat(81) }] },
    { spots: [{ id: 'a', name: 'Ok', note: 'x'.repeat(121) }] },
    { spots: [{ id: 'a', name: 'Ok', latitude: 1 }] },
    { spots: [{ id: 'a', name: 'One' }, { id: 'a', name: 'Two' }] },
    { spots: [{ id: '../x', name: 'Ok' }] },
    { spots: [], uid: 'someone-else' },
  ]) {
    assert.equal((await call('saveOwnList', bad, host)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await call('saveOwnList', { spots: many.slice(0, 50) }, host)).status, 200, 'fifty fit');

  for (const who of [await user(), await user(true, false)]) {
    assert.equal((await call('saveOwnList', { spots }, who)).status, 403, 'guests and unverified accounts keep lists on the device');
  }
  assert.equal((await call('saveOwnList', { spots })).status, 401);
});

test('rooms from an own list: no search, no usage, and the result keeps the typed spot', async () => {
  const host = await user(true, true);
  const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  const spots = [{ id: 'pho-1', name: 'Pho Real', note: 'get the #4' }, { id: 'taco-2', name: 'Taco Truck' },
    { id: 'pizza-3', name: 'Tony’s Pizza', address: '100 Main St' }];

  for (const bad of [{ roomId, spots: spots.slice(0, 1) }, { roomId, spots: [{ id: 'x', name: '' }, ...spots] },
    { roomId, spots, search: SEARCH }, { roomId: 'nope', spots }]) {
    assert.equal((await call('startRoomFromList', bad, host)).status, 400, JSON.stringify(bad).slice(0, 50));
  }
  assert.equal((await call('startRoomFromList', { roomId, spots }, guest)).status, 403, 'only the host starts');

  const started = await call('startRoomFromList', { roomId, spots }, host);
  assert.equal(started.status, 200);
  const view = started.data.result;
  assert.equal(view.candidateCount, 3);
  assert.deepEqual(view.candidates.map(card => card.id).sort(), ['pho-1', 'pizza-3', 'taco-2']);
  assert.ok(view.candidates.every(card => card.userEntered === true && card.latitude === undefined));
  const deck = (await db.doc(`restaurantDecks/${view.deckId}`).get()).data();
  assert.equal(deck.source, 'ownList');
  assert.equal(deck.provider, undefined);
  assert.equal((await db.collection('usageWeeks').where('uidHash', '!=', '').get()).docs
    .filter(doc => doc.id.startsWith(`${host.uid}_`)).length, 0, 'no live search was used');
  const again = await call('startRoomFromList', { roomId, spots }, host);
  assert.equal(again.data.result.deckId, view.deckId, 'a repeated start points at the same deck');

  for (const voter of [host, guest]) {
    assert.equal((await vote(roomId, voter, 'pho-1')).status, 200);
    for (const other of ['taco-2', 'pizza-3']) assert.equal((await vote(roomId, voter, other, false)).status, 200);
  }
  const results = (await call('roomResults', { roomId }, host)).data.result;
  assert.equal(results.results.winner, 'pho-1');
  assert.deepEqual(results.results.winnerCard, { id: 'pho-1', name: 'Pho Real', userEntered: true, note: 'get the #4' });
});

// Card IDs of the places the fake provider puts inside SEARCH's radius.
async function placesNearby() {
  const parsed = parseSearchRequest(SEARCH);
  const { restaurants } = await createFakeProvider().searchNearby(parsed);
  return eligiblePool(restaurants, parsed).kept.map(candidateId);
}
const PLACES = (fields = {}) => ({ favorites: [], never: [], useFavorites: true, useNever: true, ...fields });

test('my places: verified accounts save favorites and never; the sweep drops old details', async () => {
  const host = await user(true, true);
  const [a, b, c] = await placesNearby();
  const seenAt = Date.now() - 1000;
  const saved = await call('saveMyPlaces', PLACES({ favorites: [{ id: a, name: 'Demo Taco', seenAt }],
    never: [{ id: b, name: 'Demo Fish' }] }), host);
  assert.deepEqual([saved.status, saved.data.result], [200, { saved: 2 }]);
  const stored = (await db.doc(`userPlaces/${host.uid}`).get()).data();
  assert.deepEqual([stored.favorites, stored.never, stored.useNever], [[{ id: a, name: 'Demo Taco', seenAt }],
    [{ id: b, name: 'Demo Fish' }], true]);
  assert.equal(stored.detailsExpireAt.toMillis(), seenAt + 30 * 24 * 3600000);
  for (const bad of [{}, PLACES({ favorites: [{ id: 'ChIJprovider' }] }), PLACES({ extra: 1 }),
    PLACES({ favorites: [{ id: c }], never: [{ id: c }] })]) {
    assert.equal((await call('saveMyPlaces', bad, host)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  for (const who of [await user(), await user(true, false)]) {
    assert.equal((await call('saveMyPlaces', PLACES(), who)).status, 403, 'guests keep lists on the device');
  }

  const later = createRoomHandlers({ db, FieldValue, Timestamp, HttpsError, deleteAuthUser: async () => {},
    now: () => seenAt + 30 * 24 * 3600000 + 1 });
  assert.equal((await later.sweep()).detailsDropped, 1);
  const swept = (await db.doc(`userPlaces/${host.uid}`).get()).data();
  assert.deepEqual([swept.favorites, swept.never, swept.detailsExpireAt], [[{ id: a }], [{ id: b, name: 'Demo Fish' }],
    undefined], 'only the ID is left; never names stay');
  assert.equal((await later.sweep()).detailsDropped, 0);
});

test('room lists: members share card IDs in the lobby; the host decides what the deck uses', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const nearby = await placesNearby();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  const never = nearby.slice(0, 3);
  const favorite = nearby[nearby.length - 1];
  const share = (who, fields) => call('shareRoomLists', { roomId, favorites: [], never: [], ...fields }, who);
  assert.equal((await share(guest, { favorites: [favorite], never })).status, 200);
  assert.equal((await share(host, { never: [nearby[3]] })).status, 200);
  assert.equal((await share(outsider, {})).status, 403);
  assert.equal((await share(guest, { never: ['Demo Fish'] })).status, 400);
  assert.equal((await readRoom(roomId, guest)).status, 200);
  assert.equal((await request(`${documents}/rooms/${roomId}/lists/${guest.uid}`, undefined, guest.token, 'GET')).status,
    403, 'shared lists are server-only, even for their owner');

  const started = await call('startRoom', { roomId, search: { ...SEARCH, deckSize: 10 },
    lists: { favorites: true, never: true } }, host);
  assert.equal(started.status, 200);
  const ids = (await deckOf(roomId)).candidateIds;
  assert.ok(ids.includes(favorite), 'the favorite made it in');
  assert.ok([...never, nearby[3]].every(id => !ids.includes(id)), 'never places are left out');
  assert.equal((await db.collection(`rooms/${roomId}/lists`).get()).size, 0, 'lists go once the deck exists');
  assert.deepEqual((await share(guest, {})).data.result, { shared: false });

  // With the switches off (or an older app that sends none) the lists change nothing.
  const other = await room(host);
  await call('shareRoomLists', { roomId: other.roomId, favorites: [], never: nearby }, host);
  assert.equal((await start(other.roomId, host)).status, 200);
  assert.equal((await deckOf(other.roomId)).candidateIds.length, 5);
  for (const lists of [{ favorites: true }, { favorites: 'yes', never: false }, null]) {
    assert.equal((await call('startRoom', { roomId: other.roomId, search: SEARCH, lists }, host)).status, 400);
  }
});

test('room lists: never lists that leave too few places say so and cost nothing', async () => {
  const host = await user(true, true);
  const { roomId } = await room(host);
  await call('shareRoomLists', { roomId, favorites: [], never: await placesNearby() }, host);
  const thin = await call('startRoom', { roomId, search: SEARCH, lists: { favorites: false, never: true } }, host);
  assert.equal(thin.status, 400);
  assert.equal(thin.data.error.details.reason, 'too-few-results');
  assert.ok(thin.data.error.details.neverLeftOut > 5);
  assert.equal(thin.data.error.details.eligible, 0);
  assert.equal((await call('liveSearchStatus', {}, host)).data.result.used, 0);
  const again = await call('startRoom', { roomId, search: SEARCH, lists: { favorites: false, never: false } }, host);
  assert.equal(again.status, 200, 'starting without never lists works');
});

test('quick pick: never suggests a place on the person\'s own never list', async () => {
  const host = await user(true, true);
  const nearby = await placesNearby();
  const keep = nearby.slice(0, 12);
  const savedNever = await call('saveMyPlaces', PLACES({ never: nearby.slice(12).map(id => ({ id })) }), host);
  assert.equal(savedNever.status, 200, JSON.stringify(savedNever.data));
  const pick = await call('createQuickPick', { requestId: randomUUID(), search: { ...SEARCH, deckSize: 10 } }, host);
  assert.equal(pick.status, 200);
  const deck = (await db.doc(`restaurantDecks/${pick.data.result.deckId}`).get()).data();
  assert.ok(deck.candidateIds.every(id => keep.includes(id)));

  await call('saveMyPlaces', PLACES({ never: nearby.slice(12).map(id => ({ id })), useNever: false }), host);
  const off = await call('createQuickPick', { requestId: randomUUID(), search: { ...SEARCH, deckSize: 10 } }, host);
  const all = (await db.doc(`restaurantDecks/${off.data.result.deckId}`).get()).data().candidateIds;
  assert.equal(all.length, 10, 'with the switch off the list is not applied');
});

// Calls a handler directly as a signed-in member, with the clock moved on.
function later(minutes) {
  const handlers = createRoomHandlers({ db, FieldValue, Timestamp, HttpsError, deleteAuthUser: async () => {},
    now: () => Date.now() + minutes * 60000 });
  return (name, who, data) => handlers[name]({ auth: { uid: who.uid, token: { firebase: { sign_in_provider: 'password' },
    email_verified: true } }, data });
}
const AUTO = { auto: { booleanValue: true } };

test('lobby: a room can be joined and started for 8 hours; the hour after is only for voting', async () => {
  const host = await user(true, true); const guest = await user(); const late = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  const roomExpiry = (await expiryOf(roomId)).toMillis();
  const code = (await db.doc(`roomCodes/${joinCode}`).get()).data();
  assert.equal(code.expiresAt.toMillis(), roomExpiry - 3600000, 'the code stops working with the lobby');
  const refusal = promise => promise.then(() => 'allowed', error => error.code);
  const spots = [{ id: 'pho-1', name: 'Pho Real' }, { id: 'taco-2', name: 'Taco Truck' }];

  const after = later(8 * 60 + 1);
  assert.equal(await refusal(after('joinRoom', late, { joinCode })), 'permission-denied');
  assert.equal((await after('joinRoom', guest, { roomId })).roomId, roomId, 'members already in can reconnect');
  assert.equal(await refusal(after('rotateJoinCode', host, { roomId })), 'permission-denied');
  assert.equal(await refusal(after('startRoomFromList', host, { roomId, spots })), 'permission-denied');

  // Started at the last minute, the whole voting window still fits.
  const started = await later(8 * 60 - 1)('startRoomFromList', host, { roomId, spots });
  assert.equal(started.roomId, roomId);
  const stored = (await db.doc(`rooms/${roomId}`).get()).data();
  assert.ok(stored.votingEndsAt.toMillis() <= stored.expiresAt.toMillis() - 30 * 60000);
});

test('away: timer No votes do not count as taking part; 3 minutes without a tap counts a member out', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  for (const id of D) assert.equal((await vote(roomId, host, id)).status, 200);
  // The guest's phone cast two No votes on its own as their cards ran out.
  assert.equal((await vote(roomId, guest, D[0], false, AUTO)).status, 200);
  assert.equal((await vote(roomId, guest, D[1], false, AUTO)).status, 200);
  assert.equal((await vote(roomId, guest, D[2], true, AUTO)).status, 403, 'a timer vote is always No');
  assert.equal((await vote(roomId, guest, D[2], false, { auto: { stringValue: 'yes' } })).status, 403);

  assert.equal((await later(2)('roomResults', host, { roomId })).status, 'voting', 'two minutes is still waiting');
  const closed = await later(3.5)('roomResults', host, { roomId });
  assert.equal(closed.status, 'closed', 'no tap for three minutes counts the guest out');
  assert.equal(closed.results.likes[D[0]], 1, 'their missing cards count as No');
  assert.equal(closed.results.countedOut, 1);
});

test('away: a slow member still voting by hand is not cut off', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  for (const id of D) assert.equal((await vote(roomId, host, id)).status, 200);
  // Voting started a while ago, but the guest just voted by hand.
  await db.doc(`rooms/${roomId}`).update({ startedAt: Timestamp.fromMillis(Date.now() - 10 * 60000) });
  assert.equal((await vote(roomId, guest, D[0], true)).status, 200);
  assert.equal((await later(2)('roomResults', host, { roomId })).status, 'voting');
  assert.equal((await later(3.5)('roomResults', host, { roomId })).status, 'closed');
});

test('host waiting: the host sees who is still voting by roster name, never account IDs; others see no list', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  for (const id of D) assert.equal((await vote(roomId, host, id)).status, 200);
  assert.equal((await vote(roomId, guest, D[0], true)).status, 200);
  assert.equal((await vote(roomId, guest, D[1], false)).status, 200);
  const waiting = await later(1.5)('roomResults', host, { roomId });
  assert.equal(waiting.status, 'voting');
  assert.deepEqual(waiting.progress.people.map(({ name, host: isHost, done }) => ({ name, isHost, done })), [
    { name: null, isHost: false, done: false },
    { name: null, isHost: true, done: true },
  ], 'still voting first; a guest has no name');
  assert.deepEqual([waiting.progress.votesIn, waiting.progress.votesTotal], [D.length + 2, D.length * 2],
    'votes only as a total');
  assert.ok(!('votes' in waiting.progress.people[0]), 'not how far each person has got');
  assert.ok(waiting.progress.people[0].inactiveSeconds >= 89 && waiting.progress.people[0].inactiveSeconds < 120);
  const shown = JSON.stringify(waiting.progress);
  assert.ok(!shown.includes(guest.uid) && !shown.includes(host.uid) && !shown.includes('uid'));
  assert.equal((await later(1.5)('roomResults', guest, { roomId })).progress, undefined, 'only the host gets the list');
});

test('host waiting: finishing without inactive people is host-only, needs a minute without a hand vote, and closes the room', async () => {
  const host = await user(true, true); const guest = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await start(roomId, host)).status, 200);
  const D = (await deckOf(roomId)).candidateIds;
  for (const id of D) assert.equal((await vote(roomId, host, id)).status, 200);
  assert.equal((await vote(roomId, guest, D[0], true)).status, 200);
  const finish = { roomId, finish: 'inactive' };
  assert.equal((await later(0.5)('roomResults', host, finish)).status, 'voting', 'half a minute is not inactive yet');
  await assert.rejects(later(1.5)('roomResults', guest, finish), error => error.code === 'permission-denied');
  const closed = await later(1.5)('roomResults', host, finish);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.results.likes[D[0]], 2, 'votes already cast still count');
  assert.equal(closed.results.countedOut, 1, 'the result says one person was finished without');
  assert.equal((await call('roomResults', { roomId, finish: 'everyone' }, host)).status, 400);
});

test('no timer: the room learns that someone votes without one, never who', async () => {
  const host = await user(true, true); const guest = await user(); const outsider = await user();
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  const set = (who, noTimer) => call('setNoTimer', { roomId, noTimer }, who);
  assert.deepEqual((await set(guest, true)).data.result, { untimed: true });
  const seen = await readRoom(roomId, host);
  assert.equal(seen.data.fields.untimed.booleanValue, true);
  assert.ok(!JSON.stringify(seen.data).includes(guest.uid), 'the room does not say who');
  assert.deepEqual((await set(host, true)).data.result, { untimed: true });
  assert.deepEqual((await set(guest, false)).data.result, { untimed: true }, 'the host still has none');
  assert.deepEqual((await set(host, false)).data.result, { untimed: false });
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().untimed, false);
  assert.equal((await set(outsider, true)).status, 403);
  for (const data of [{ roomId }, { roomId, noTimer: 'yes' }, { roomId, noTimer: true, reason: 'screen reader' }]) {
    assert.equal((await call('setNoTimer', data, guest)).status, 400, JSON.stringify(data));
  }
  assert.equal((await readMember(roomId, guest.uid, host)).status, 403, 'members cannot read each other');
});

test('nicknames: verified accounts only, checked by the server, shown on the roster by seat', async () => {
  const host = await user(true, true); const guest = await user(); const unverified = await user(true, false);
  const nickname = (who, value) => call('setNickname', { nickname: value }, who);
  assert.equal((await nickname(guest, 'Sneaky')).status, 403, 'guests stay "Guest"');
  assert.equal((await nickname(unverified, 'Sneaky')).status, 403);
  for (const [value, reason] of [['<script>', 'nickname-format'], ['evil.com', 'nickname-format'], ['a', 'nickname-format'],
    ['sh1t', 'nickname-blocked'], ['Host', 'nickname-blocked']]) {
    const refused = await nickname(host, value);
    assert.equal(refused.status, 400, value);
    assert.deepEqual(refused.data.error.details, { reason }, value);
  }
  for (const data of [{}, { nickname: 5 }, { nickname: 'Dalton', uid: guest.uid }]) {
    assert.equal((await call('setNickname', data, host)).status, 400, JSON.stringify(data));
  }
  assert.deepEqual((await nickname(host, '  Dalton ')).data.result, { nickname: 'Dalton' });
  assert.equal((await db.doc(`userProfiles/${host.uid}`).get()).data().nickname, 'Dalton');

  const { roomId, joinCode } = await room(host);
  const member = await user(true, true);
  assert.equal((await nickname(member, 'WinnerDinner')).status, 200);
  for (const who of [guest, member]) assert.equal((await join(joinCode, who)).status, 200);
  const roster = async () => Object.values((await db.doc(`rooms/${roomId}`).get()).data().roster)
    .map(({ name, host: isHost }) => `${name}${isHost ? ' (host)' : ''}`).sort();
  assert.deepEqual(await roster(), ['Dalton (host)', 'WinnerDinner', 'null']);
  const seen = await readRoom(roomId, guest);
  assert.ok(!JSON.stringify(seen.data).includes(member.uid), "members see seats, never each other's UIDs");
  const seat = (await readMember(roomId, member.uid, member)).data.fields.seat.stringValue;
  assert.equal((await db.doc(`rooms/${roomId}`).get()).data().roster[seat].name, 'WinnerDinner', 'a member finds their own seat');

  // A change shows in the lobby straight away; clearing it shows them as a guest.
  assert.equal((await nickname(member, 'Sam')).status, 200);
  assert.deepEqual(await roster(), ['Dalton (host)', 'Sam', 'null']);
  assert.deepEqual((await nickname(member, '')).data.result, { nickname: null });
  assert.equal((await db.doc(`userProfiles/${member.uid}`).get()).exists, false);
  assert.deepEqual(await roster(), ['Dalton (host)', 'null', 'null']);

  // Reconnecting picks up a name changed elsewhere; a removed member leaves the roster.
  await db.doc(`userProfiles/${member.uid}`).set({ nickname: 'Rando1122' });
  assert.equal((await reconnect(roomId, member)).status, 200);
  assert.deepEqual(await roster(), ['Dalton (host)', 'Rando1122', 'null']);
  assert.equal((await call('revokeMember', { roomId, memberUid: guest.uid }, host)).status, 200);
  assert.deepEqual(await roster(), ['Dalton (host)', 'Rando1122']);

  // Once voting starts the roster stays as it was.
  assert.equal((await start(roomId, host)).status, 200);
  assert.equal((await nickname(member, 'Late')).status, 200);
  assert.deepEqual(await roster(), ['Dalton (host)', 'Rando1122']);
});

// A closed room whose winner and backup are the first two cards of its deck.
async function closedRoom(host, members = []) {
  const { roomId, joinCode } = await room(host);
  for (const member of members) assert.equal((await join(joinCode, member)).status, 200);
  assert.equal((await call('startRoom', { roomId, search: { ...SEARCH, deckSize: 10 } }, host)).status, 200);
  assert.equal((await call('closeRoom', { roomId }, host)).status, 200);
  const { results } = (await db.doc(`rooms/${roomId}`).get()).data();
  return { roomId, winner: results.winner, backup: results.backup, deck: (await deckOf(roomId)).candidateIds };
}
const report = (who, fields) => call('reportPlace', fields, who);

test('reports: only verified accounts, only for a place they were shown, once each', async () => {
  const host = await user(true, true); const guest = await user(); const unverified = await user(true, false);
  const outsider = await user(true, true);
  const shown = await closedRoom(host, [guest, unverified]);
  const closed = { roomId: shown.roomId, cardId: shown.winner, kind: 'closed' };
  assert.equal((await report(guest, closed)).status, 403, 'guests hide places on their device only');
  assert.equal((await report(unverified, closed)).status, 403);
  assert.equal((await report(outsider, closed)).status, 403, 'not in the room');
  assert.equal((await report(host, { ...closed, cardId: shown.deck[5] })).status, 403, 'neither winner nor backup');
  for (const bad of [{ ...closed, kind: 'rude' }, { ...closed, cardId: 'ChIJprovider' }, { cardId: shown.winner,
    kind: 'closed' }, { ...closed, quickPickId: 'a'.repeat(24) }, { ...closed, extra: 1 }]) {
    assert.equal((await report(host, bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.deepEqual((await report(host, closed)).data.result, { counted: true });
  assert.deepEqual((await report(host, closed)).data.result, { counted: false }, 'one report per account');
  assert.deepEqual((await report(host, { ...closed, cardId: shown.backup })).data.result, { counted: true },
    'the backup was shown too');
  // The fake places have no website or phone, so there is nothing to report wrong.
  assert.equal((await report(host, { ...closed, kind: 'website' })).status, 403);
  assert.equal((await report(host, { ...closed, kind: 'phone' })).status, 403);
  assert.equal((await report(host, { ...closed, kind: 'location' })).status, 200);
  const entries = await db.collectionGroup('byAccount').get();
  assert.equal(entries.size, 3);
  assert.ok(entries.docs.every(entry => !JSON.stringify(entry.data()).includes(host.uid)), 'no UID is stored');
  assert.equal((await request(`${documents}/placeReports/${shown.winner}/byAccount/${entries.docs[0].id}`, undefined,
    host.token, 'GET')).status, 403, 'reports are server-only');

  // An own-list room has no places to report.
  const listRoom = await room(host);
  const spots = [{ id: 'own-1', name: 'Pizza Place' }, { id: 'own-2', name: 'Noodle Bar' }];
  assert.equal((await call('startRoomFromList', { roomId: listRoom.roomId, spots }, host)).status, 200);
  await call('closeRoom', { roomId: listRoom.roomId }, host);
  const typed = (await db.doc(`rooms/${listRoom.roomId}`).get()).data().results.winner;
  assert.equal((await report(host, { roomId: listRoom.roomId, cardId: typed, kind: 'closed' })).status, 400);
});

test('reports: three accounts hide a closed place for everyone; wrong buttons go the same way', async () => {
  const host = await user(true, true);
  const members = [await user(true, true), await user(true, true)];
  const shown = await closedRoom(host, members);
  // A website and phone on the result, as a real listing would have.
  await db.doc(`rooms/${shown.roomId}`).update({ 'results.winnerCard.website': 'https://example.test',
    'results.winnerCard.phone': '+15550100' });
  const closed = { roomId: shown.roomId, cardId: shown.winner, kind: 'closed' };
  for (const [i, who] of [host, ...members].entries()) {
    assert.equal((await report(who, closed)).status, 200);
    assert.equal((await db.doc(`placeFlags/${shown.winner}`).get()).exists, i === 2, `after ${i + 1} reports`);
  }
  for (const who of [host, ...members]) assert.equal((await report(who, { ...closed, kind: 'phone' })).status, 200);
  for (const who of [host, members[0]]) assert.equal((await report(who, { ...closed, kind: 'website' })).status, 200);
  const flag = (await db.doc(`placeFlags/${shown.winner}`).get()).data();
  const day = 24 * 3600000;
  assert.ok(Math.abs(flag.closedUntil.toMillis() - (Date.now() + 180 * day)) < 60000);
  assert.ok(flag.phoneUntil && !flag.websiteUntil, 'two website reports are not enough');
  assert.equal(typeof flag.name, 'string');
  assert.ok(Math.abs(flag.detailsExpireAt.toMillis() - (Date.now() + 30 * day)) < 60000);

  // The next search leaves it out, for anyone.
  const stranger = await user(true, true);
  const next = await room(stranger);
  assert.equal((await call('startRoom', { roomId: next.roomId, search: { ...SEARCH, deckSize: 25 } }, stranger))
    .status, 200);
  const deck = await deckOf(next.roomId);
  assert.ok(!deck.candidateIds.includes(shown.winner));
  assert.ok(deck.candidateIds.includes(shown.backup), 'one report is not enough for the backup');
  assert.equal(deck.pool.reportedClosed, 1);

  // After 180 days it comes back unless reported again; the details go after 30.
  const at = days => createRoomHandlers({ db, FieldValue, Timestamp, HttpsError, deleteAuthUser: async () => {},
    now: () => Date.now() + days * day });
  assert.ok((await at(31).sweep()).detailsDropped >= 1);
  const swept = (await db.doc(`placeFlags/${shown.winner}`).get()).data();
  assert.deepEqual([swept.name, swept.address, Boolean(swept.closedUntil)], [undefined, undefined, true]);
});

test('reports: a phone or website reported wrong is cleared from new decks', async () => {
  const [a, b] = await placesNearby();
  const until = Timestamp.fromMillis(Date.now() + 3600000);
  await db.doc(`placeFlags/${a}`).set({ websiteUntil: until, phoneUntil: until, expiresAt: until });
  await db.doc(`placeFlags/${b}`).set({ closedUntil: Timestamp.fromMillis(Date.now() - 1000), expiresAt: until });
  const host = await user(true, true);
  const { roomId } = await room(host);
  assert.equal((await call('startRoom', { roomId, search: { ...SEARCH, deckSize: 25 } }, host)).status, 200);
  const deck = await deckOf(roomId);
  const card = deck.candidates.find(candidate => candidate.id === a);
  assert.deepEqual([card.website, card.phone], [null, null]);
  assert.ok(deck.candidateIds.includes(b), 'hiding that has run out no longer applies');
});

test('reports: a Quick Pick card can be reported once revealed; deletion takes the reports', async () => {
  const host = await user(true, true);
  const pick = (await call('createQuickPick', { requestId: randomUUID(), search: { ...SEARCH, deckSize: 10 } }, host))
    .data.result;
  const { order } = (await db.doc(`quickPicks/${pick.quickPickId}`).get()).data();
  const fields = { quickPickId: pick.quickPickId, cardId: order[0], kind: 'closed' };
  assert.equal((await report(host, { ...fields, cardId: order[1] })).status, 403, 'not revealed yet');
  assert.equal((await report(await user(true, true), fields)).status, 403, 'someone else\'s pick');
  assert.equal((await report(host, fields)).status, 200);
  assert.equal((await call('rerollQuickPick', { quickPickId: pick.quickPickId, from: 0 }, host)).status, 200);
  assert.equal((await report(host, { ...fields, cardId: order[1] })).status, 200);
  assert.equal((await db.collectionGroup('byAccount').get()).size, 2);
  assert.equal((await call('deleteAccount', {}, host)).status, 200);
  assert.equal((await db.collectionGroup('byAccount').get()).size, 0);
});

test('reports: places the person reported closed stay out of their picks and rooms', async () => {
  const host = await user(true, true); const guest = await user();
  const nearby = await placesNearby();
  const gone = nearby.slice(0, 3);
  const saved = await call('saveMyPlaces', PLACES({ closed: gone.map(id => ({ id, name: 'Gone' })),
    useNever: false }), host);
  assert.deepEqual(saved.data.result, { saved: 3 });
  // An older app saves without the closed list; it stays.
  assert.equal((await call('saveMyPlaces', PLACES({ never: [{ id: nearby[3] }] }), host)).status, 200);
  assert.deepEqual((await db.doc(`userPlaces/${host.uid}`).get()).data().closed.map(place => place.id), gone);
  assert.equal((await call('saveMyPlaces', PLACES({ closed: [{ id: gone[0] }], never: [{ id: gone[0] }] }), host))
    .status, 400, 'a place is on one list');
  const pick = await call('createQuickPick', { requestId: randomUUID(), search: { ...SEARCH, deckSize: 25 } }, host);
  const picked = (await db.doc(`restaurantDecks/${pick.data.result.deckId}`).get()).data().candidateIds;
  assert.ok(gone.every(id => !picked.includes(id)), 'even with the never switch off');

  // A guest's closed places leave the room's deck whatever the host's switches say.
  const { roomId, joinCode } = await room(host);
  assert.equal((await join(joinCode, guest)).status, 200);
  assert.equal((await call('shareRoomLists', { roomId, favorites: [], never: [], closed: [nearby[4]] }, guest))
    .status, 200);
  assert.equal((await call('startRoom', { roomId, search: { ...SEARCH, deckSize: 25 },
    lists: { favorites: false, never: false } }, host)).status, 200);
  assert.ok(!(await deckOf(roomId)).candidateIds.includes(nearby[4]));
});

test('notice cards: off by default; when switched on, room decks carry them beside the places', async () => {
  const host = await user(true, true);
  const off = await room(host);
  const plain = await call('startRoom', { roomId: off.roomId, search: { ...SEARCH, deckSize: 10 } }, host);
  assert.equal(plain.data.result.notices, undefined);
  assert.equal((await deckOf(off.roomId)).notices, undefined);

  await db.doc('config/liveSearch').update({ deckNotices: { enabled: true, every: 4, title: 'A word from us',
    text: 'Thanks for deciding with us.' } });
  const on = await room(host);
  const started = (await call('startRoom', { roomId: on.roomId, search: { ...SEARCH, deckSize: 10 } }, host))
    .data.result;
  const deck = await deckOf(on.roomId);
  assert.deepEqual(deck.notices.map(card => card.after), [4, 8]);
  assert.deepEqual(started.notices, deck.notices);
  const again = (await call('startRoom', { roomId: on.roomId, search: SEARCH }, host)).data.result;
  assert.equal(again.deckId, started.deckId, 'a repeat points at the stored deck, which has the notices');
  assert.equal(deck.candidateIds.length, 10, 'notices are not candidates');
  assert.equal((await vote(on.roomId, host, 'n1')).status, 403, 'nobody can vote on a notice');
  assert.ok(deck.candidates.every(candidate => !('photoUrl' in candidate)), 'photos stay off');

  const pick = (await call('createQuickPick', { requestId: randomUUID(), search: { ...SEARCH, deckSize: 10 } }, host))
    .data.result;
  assert.equal((await db.doc(`restaurantDecks/${pick.deckId}`).get()).data().notices, undefined,
    'a Quick Pick shows one place at a time');
});

test('usage counts, activity records and place wins are server-only', async () => {
  const someone = await user(true, true);
  await call('countEvent', { name: 'resultMap' }, someone);
  for (const path of ['metrics/2026-11-06-0', `userActivity/${someone.uid}`, 'placeStats/c00000000000000000000']) {
    assert.equal((await request(`${documents}/${path}`, undefined, someone.token, 'GET')).status, 403, path);
  }
  assert.equal((await request(`${documents}/metrics`, undefined, someone.token, 'GET')).status, 403);
  assert.equal((await call('insightsReport', { from: '2026-11-01', to: '2026-11-06' }, someone)).status, 403);
});

test('live search: deleting an account and making a new one with the same email keeps this week\'s searches', async () => {
  const email = `${randomUUID()}@example.test`;
  const first = await user(true, true, email);
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, first)).status, 200);
  }
  assert.equal((await call('deleteAccount', {}, first)).status, 200);
  const carried = (await db.collection('usageCarry').get()).docs;
  assert.equal(carried.length, 1);
  const record = carried[0].data();
  assert.deepEqual(Object.keys(record).sort(), ['expiresAt', 'since', 'used', 'weekKey']);
  assert.equal(record.used, 2);
  assert.ok(!carried[0].id.includes(email.split('@')[0]), 'only a keyed hash names the record');
  assert.ok(record.expiresAt.toMillis() - Date.now() <= 7 * 24 * 3600000, 'kept until the week resets');

  // A differently capitalised address is the same address.
  const second = await user(true, true, email.toUpperCase());
  let status = (await call('liveSearchStatus', {}, second)).data.result;
  assert.deepEqual([status.weeklyCap, status.used, status.remaining], [20, 2, 18]);
  assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, second)).status, 200);
  assert.equal((await call('deleteAccount', {}, second)).status, 200);
  assert.equal((await db.doc(carried[0].ref.path).get()).data().used, 3, 'a second re-creation adds on');

  const third = await user(true, true, email);
  status = (await call('liveSearchStatus', {}, third)).data.result;
  assert.deepEqual([status.used, status.remaining], [3, 17]);
  // Someone else starts fresh.
  const other = (await call('liveSearchStatus', {}, await user(true, true))).data.result;
  assert.deepEqual([other.used, other.remaining], [0, 20]);
});

test('live search: re-creating an account stays inside the first account\'s new-account allowance', async () => {
  await db.doc('config/liveSearch').set({ enabled: true, weeklyCaps: { free: 10 }, monthlyCallStop: 3500 });
  const email = `${randomUUID()}@example.test`;
  const first = await user(true, true, email);
  assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, first)).status, 200);
  assert.equal((await call('deleteAccount', {}, first)).status, 200);
  const again = await user(true, true, email);
  const status = (await call('liveSearchStatus', {}, again)).data.result;
  assert.deepEqual([status.weeklyCap, status.used, status.remaining, status.newAccount], [3, 1, 2, true]);
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, again)).status, 200);
  }
  const refused = await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, again);
  assert.equal(refused.status, 429);
  assert.equal(refused.data.error.details.reason, 'new-account-cap');
});

test('live search: a returning email is held to what is left of the weekly cap', async () => {
  await db.doc('config/liveSearch').set({ enabled: true, weeklyCaps: { free: 3 }, monthlyCallStop: 3500,
    newAccounts: { enabled: false } });
  const email = `${randomUUID()}@example.test`;
  const first = await user(true, true, email);
  for (let i = 0; i < 3; i++) {
    assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, first)).status, 200);
  }
  assert.equal((await call('deleteAccount', {}, first)).status, 200);
  const again = await user(true, true, email);
  const refused = await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, again);
  assert.equal(refused.status, 429);
  assert.equal(refused.data.error.details.reason, 'weekly-cap');
});

test('live search: a just-created account gets the new-account allowance, read from Auth', async () => {
  await db.doc('config/liveSearch').set({ enabled: true, weeklyCaps: { free: 10 }, monthlyCallStop: 3500 });
  const host = await user(true, true);
  const status = (await call('liveSearchStatus', {}, host)).data.result;
  assert.deepEqual([status.weeklyCap, status.remaining, status.newAccount], [3, 3, true]);
  for (let i = 0; i < 3; i++) {
    assert.equal((await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, host)).status, 200);
  }
  const refused = await call('createQuickPick', { requestId: randomUUID(), search: SEARCH }, host);
  assert.equal(refused.status, 429);
  assert.equal(refused.data.error.details.reason, 'new-account-cap');
  assert.ok(Date.parse(refused.data.error.details.resetsAt) > Date.now() + 23 * 3600000);
});
