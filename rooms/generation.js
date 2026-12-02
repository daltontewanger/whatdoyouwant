// The one path every live deck takes, for a Group Room or a Quick Pick: reserve
// the person's weekly search and the provider budget, search outside any
// transaction, then commit the deck and settle. Anything that ends without a
// committed deck refunds the search; provider calls that happened always count.
const { randomBytes, createHash } = require('node:crypto');
const { buildDeck, candidateId } = require('./search/deck');
const { activeFlags } = require('./place-reports');
const { deckDocument, noticeCards } = require('./decks');
const { weekOf, monthOf, liveSearchConfig, deckFeatures, allowanceFor, DAY_MS, WEEK_MS } = require('./quota');
const { searchCounts, tooFewCounts } = require('./metrics');

// Longer than the callable timeout, so a lease only expires once its call is gone.
const LEASE_MS = 90 * 1000;
const RECONCILE_BATCH = 200;
// Shares of the monthly stop that log a warning, so an alert can fire well
// before live search pauses itself.
const USAGE_WARNINGS = [0.5, 0.8];

const digest = value => createHash('sha256').update(value).digest('hex');

/**
 * A target is the room or Quick Pick a deck is for:
 *   check(tx)  reads only; returns { done: view } when the target already has a
 *              deck, { ready: context } when one may be made, or throws to refuse.
 *   commit(tx, deck, built, context)  writes the target and returns
 *              { view, expiresAt } (the deck's expiry).
 */
function createGeneration({ db, FieldValue, Timestamp, HttpsError, provider, now, newSeed, log,
  retryTransient, metrics, accountCreatedAt = async () => null }) {
  const configRef = db.doc('config/liveSearch');
  const leaseRef = (mode, targetId) => db.doc(`deckGenerations/${mode}_${targetId}`);
  const weekRef = (uid, week) => db.doc(`usageWeeks/${uid}_${week.key}`);
  // Searches a deleted account used this week, kept under a keyed hash of its
  // verified email so a new account with that address carries them on.
  const carryRef = key => db.doc(`usageCarry/${key}`);
  const carriedIn = (carry, week) => (carry?.exists && carry.data().weekKey === week.key ? carry.data().used : 0);
  // The oldest creation time among this account and the deleted ones it
  // carries on from, so re-creating an account doesn't restart the smaller
  // allowance new accounts get.
  const firstCreated = (carry, week, createdAt) => {
    const since = carriedIn(carry, week) ? carry.data().since?.toMillis?.() : null;
    const known = [since, createdAt].filter(Number.isFinite);
    return known.length ? Math.min(...known) : null;
  };
  // Each provider has its own ledger, so the fake provider never spends HERE's budget.
  const monthRef = month => db.doc(`usageMonths/${provider.id}_${month}`);
  const paused = () => new HttpsError('unavailable', 'Live search is paused.', { reason: 'live-search-paused' });
  const owns = (snapshot, reservation) => snapshot.exists && snapshot.data().status === 'executing' &&
    snapshot.data().token === reservation.token;

  // When the account was created, or null when Auth can't say; an unknown age
  // gets the normal allowance rather than blocking the search.
  async function createdAtOf(uid) {
    try {
      const at = await accountCreatedAt(uid);
      return Number.isFinite(at) ? at : null;
    } catch {
      log({ event: 'account_age_unknown' });
      return null;
    }
  }

  async function reserve({ uid, carryKey, mode, targetId, target }) {
    const lease = leaseRef(mode, targetId);
    const token = randomBytes(8).toString('hex');
    const createdAt = await createdAtOf(uid);
    return db.runTransaction(async tx => {
      const at = now();
      const week = weekOf(at);
      const month = monthOf(at);
      const [checked, config, usage, ledger, entitlement, running, carry] = await Promise.all([
        target.check(tx), tx.get(configRef), tx.get(weekRef(uid, week)), tx.get(monthRef(month)),
        tx.get(db.doc(`entitlements/${uid}`)), tx.get(lease), carryKey ? tx.get(carryRef(carryKey)) : null]);
      // A target that already has its deck costs nothing, paused or not.
      if (checked.done) return { done: checked.done };
      if (running.exists && running.data().status === 'executing' && running.data().leaseExpiresAt.toMillis() > at) {
        throw new HttpsError('aborted', 'Already starting.', { reason: 'in-progress' });
      }
      const settings = liveSearchConfig(config.exists ? config.data() : null);
      if (!settings.enabled) {
        log({ event: 'live_search_paused', reason: settings.pausedReason });
        throw paused();
      }
      const carried = carriedIn(carry, week);
      const { cap, reason, resetsAt } = allowanceFor({ config: settings, data: config.data(),
        entitlement: entitlement.data()?.entitlement ?? 'free', createdAt: firstCreated(carry, week, createdAt), at,
        week });
      const taken = (usage.data()?.used ?? 0) + (usage.data()?.reserved ?? 0) + carried;
      if (taken >= cap) {
        log({ event: reason === 'weekly-cap' ? 'weekly_cap_reached' : 'new_account_cap_reached', cap });
        throw new HttpsError('resource-exhausted', 'No live searches left for now.',
          { reason, resetsAt: new Date(resetsAt).toISOString() });
      }
      const calls = provider.maxCallsPerSearch;
      const spent = (ledger.data()?.callsReserved ?? 0) + (ledger.data()?.callsCompleted ?? 0);
      if (spent + calls > settings.monthlyCallStop) {
        log({ event: 'live_search_paused', reason: 'monthly-stop', provider: provider.id });
        throw paused();
      }
      for (const share of USAGE_WARNINGS) {
        const mark = settings.monthlyCallStop * share;
        if (spent < mark && spent + calls >= mark) {
          log({ event: 'live_search_usage', provider: provider.id, month, share, calls: spent + calls,
            stop: settings.monthlyCallStop });
        }
      }
      const updatedAt = FieldValue.serverTimestamp();
      tx.set(weekRef(uid, week), { uidHash: digest(uid), weekStartsAt: Timestamp.fromMillis(week.startsAt),
        resetsAt: Timestamp.fromMillis(week.resetsAt), used: FieldValue.increment(0),
        reserved: FieldValue.increment(1), updatedAt, expiresAt: Timestamp.fromMillis(week.resetsAt + WEEK_MS) }, { merge: true });
      tx.set(monthRef(month), { provider: provider.id, month, callsReserved: FieldValue.increment(calls), updatedAt },
        { merge: true });
      tx.set(lease, { token, status: 'executing', uidHash: digest(uid), mode, targetId,
        weekPath: weekRef(uid, week).path, monthPath: monthRef(month).path, provider: provider.id,
        callsReserved: calls, leaseExpiresAt: Timestamp.fromMillis(at + LEASE_MS),
        createdAt: updatedAt, expiresAt: Timestamp.fromMillis(at + DAY_MS) });
      return { reservation: { token, lease, week: weekRef(uid, week), month: monthRef(month), calls },
        features: deckFeatures(config.exists ? config.data() : null) };
    });
  }

  // Moves a reservation to its outcome. Runs after the transaction's reads.
  function settleInto(tx, reservation, { charged, calls, status, deckId = null }) {
    const updatedAt = FieldValue.serverTimestamp();
    tx.update(reservation.week, { reserved: FieldValue.increment(-1),
      ...(charged ? { used: FieldValue.increment(1) } : {}), updatedAt });
    tx.update(reservation.month, { callsReserved: FieldValue.increment(-reservation.calls),
      callsCompleted: FieldValue.increment(calls),
      ...(charged ? { generationsCompleted: FieldValue.increment(1) } : {}), updatedAt });
    tx.update(reservation.lease, { status, callsCompleted: calls, deckId, settledAt: updatedAt });
  }

  async function refund(reservation, calls, status) {
    await retryTransient(() => db.runTransaction(async tx => {
      // Already settled by the sweep after the lease expired: nothing left to give back.
      if (!owns(await tx.get(reservation.lease), reservation)) return;
      settleInto(tx, reservation, { charged: false, calls, status });
    }));
  }

  // What reports have hidden for everyone among these places: closed ones,
  // and places whose website or phone was reported wrong.
  async function reportedFlags(restaurants) {
    const ids = [...new Set(restaurants.filter(record => record?.provider && record.providerPlaceId)
      .map(candidateId))];
    if (!ids.length) return new Map();
    const at = now();
    const flags = await db.getAll(...ids.map(id => db.doc(`placeFlags/${id}`)));
    return new Map(flags.filter(flag => flag.exists).map(flag => [flag.id, activeFlags(flag.data(), at)]));
  }

  // `lists` holds the never, closed and favorite card IDs this deck should honour.
  // `counts` adds to the usage counts once the deck is made.
  async function generateDeck({ uid, carryKey = null, mode, targetId, search, target, lists = {}, counts = {} }) {
    // Wall-clock stage timings for the log; the injected clock is for limits.
    const began = Date.now();
    let reserved;
    try {
      reserved = await reserve({ uid, carryKey, mode, targetId, target });
    } catch (error) {
      const reason = error?.details?.reason;
      if (reason === 'weekly-cap') await metrics.add({ weeklyCapHits: 1 });
      if (reason === 'new-account-cap') await metrics.add({ newAccountCapHits: 1 });
      if (reason === 'live-search-paused') await metrics.add({ livePausedHits: 1 });
      throw error;
    }
    if (reserved.done) return reserved.done;
    const { reservation, features } = reserved;
    const reservedAt = Date.now();

    // The seed comes first so the provider can use it to vary where it looks.
    const seed = newSeed();
    let result;
    try {
      result = await provider.searchNearby(search, { seed });
    } catch (error) {
      // When a provider cannot say how many calls went out, assume the worst case.
      const calls = Number.isInteger(error?.providerCalls) ? error.providerCalls : reservation.calls;
      await refund(reservation, calls, 'failed');
      log({ event: 'search_failed', provider: provider.id, providerCalls: calls });
      await metrics.add({ searchesFailed: 1, providerCalls: calls });
      throw new HttpsError('unavailable', 'Restaurant search is unavailable.');
    }
    const calls = result.providerCalls;
    const searchedAt = Date.now();
    let flags;
    try {
      flags = await retryTransient(() => reportedFlags(result.restaurants));
    } catch (error) {
      await refund(reservation, calls, 'failed');
      throw error;
    }
    const closed = [...(lists.closed ?? []), ...[...flags].filter(([, flag]) => flag.closed).map(([id]) => id)];
    const built = buildDeck(result.restaurants, search, { seed, never: lists.never, closed,
      favorites: lists.favorites });
    // Local favorites, only while that switch is on; a failed read just
    // leaves the badges off.
    let hot = new Set();
    if (features.hotPicks) {
      try {
        hot = await metrics.hotPicks(built.candidates.map(candidate => candidate.id));
      } catch {
        hot = new Set();
      }
    }
    built.candidates = built.candidates.map(candidate => {
      const flag = flags.get(candidate.id);
      const { photoUrl, ...card } = candidate;
      return { ...card, ...(features.photos && photoUrl ? { photoUrl } : {}),
        ...(flag?.website ? { website: null } : {}), ...(flag?.phone ? { phone: null } : {}),
        ...(hot.has(candidate.id) ? { popular: true } : {}) };
    });
    // A Quick Pick shows one place at a time, so only rooms get notice cards.
    built.notices = mode === 'room' ? noticeCards(built.candidates.length, features.notices) : [];
    // Nothing is stored or charged for a pool too thin to use; the person is
    // asked to widen the search, or to start without never lists when those
    // took out what would have been enough.
    if (!built.pool.sufficient) {
      await refund(reservation, calls, 'too-few-results');
      await metrics.add({ ...tooFewCounts(search), providerCalls: calls });
      throw new HttpsError('failed-precondition', 'Too few restaurants match.',
        { reason: 'too-few-results', eligible: built.pool.eligible - built.pool.neverLeftOut,
          minimum: built.pool.minimum, ...(built.pool.neverLeftOut ? { neverLeftOut: built.pool.neverLeftOut } : {}) });
    }

    const deck = db.doc(`restaurantDecks/${randomBytes(12).toString('hex')}`);
    let outcome;
    try {
      outcome = await db.runTransaction(async tx => {
        const [lease, checked] = await Promise.all([tx.get(reservation.lease), target.check(tx)]);
        if (!owns(lease, reservation)) return { lost: true, done: checked.done ?? null };
        if (checked.done) {
          settleInto(tx, reservation, { charged: false, calls, status: 'superseded' });
          return { done: checked.done };
        }
        const { view, expiresAt } = target.commit(tx, deck, built, checked.ready);
        tx.create(deck, deckDocument({ ownerUid: uid, targetType: mode, targetId, provider, result, request: search,
          built, seed, expiresAt, generatedAt: FieldValue.serverTimestamp() }));
        settleInto(tx, reservation, { charged: true, calls, status: 'completed', deckId: deck.id });
        return { view };
      });
    } catch (error) {
      await refund(reservation, calls, 'failed');
      throw error;
    }
    // Counts only: no UID, location or restaurant names.
    log({ event: 'deck_created', mode, provider: provider.id, providerCalls: calls, eligible: built.pool.eligible,
      reportedClosed: built.pool.reportedClosed, neverLeftOut: built.pool.neverLeftOut, favoritesIncluded: built.pool.favoritesIncluded,
      selected: built.pool.selected, kept: Boolean(outcome.view), reserveMs: reservedAt - began,
      providerMs: searchedAt - reservedAt, commitMs: Date.now() - searchedAt });
    if (outcome.view) {
      await metrics.add({ ...searchCounts({ mode, search, pool: built.pool, candidates: built.candidates.length,
        providerCalls: calls, providerMs: searchedAt - reservedAt, at: now() }), ...counts });
      return outcome.view;
    }
    await metrics.add({ providerCalls: calls });
    if (outcome.done) return outcome.done;
    throw new HttpsError('unavailable', 'Please try again.');
  }

  // Leases whose call never settled (a crash or timeout). The provider outcome
  // is unknown, so the reserved calls count as used and the search is refunded.
  async function reconcile() {
    const stale = await db.collection('deckGenerations').where('status', '==', 'executing')
      .where('leaseExpiresAt', '<=', Timestamp.fromMillis(now())).limit(RECONCILE_BATCH).get();
    let settled = 0;
    for (const snapshot of stale.docs) {
      settled += await retryTransient(() => db.runTransaction(async tx => {
        const current = await tx.get(snapshot.ref);
        const lease = current.data();
        if (lease?.status !== 'executing' || lease.leaseExpiresAt.toMillis() > now()) return 0;
        settleInto(tx, { lease: snapshot.ref, week: db.doc(lease.weekPath), month: db.doc(lease.monthPath),
          calls: lease.callsReserved }, { charged: false, calls: lease.callsReserved, status: 'expired' });
        return 1;
      }));
    }
    return settled;
  }

  // What the app shows: searches left this week, when they reset, and whether
  // live search is paused. Read-only.
  async function allowance(uid, carryKey = null) {
    const at = now();
    const week = weekOf(at);
    const [config, usage, entitlement, ledger, createdAt, carry] = await Promise.all([configRef.get(),
      weekRef(uid, week).get(), db.doc(`entitlements/${uid}`).get(), monthRef(monthOf(at)).get(), createdAtOf(uid),
      carryKey ? carryRef(carryKey).get() : null]);
    const settings = liveSearchConfig(config.exists ? config.data() : null);
    const carried = carriedIn(carry, week);
    const { cap, resetsAt, newAccount } = allowanceFor({ config: settings, data: config.data(),
      entitlement: entitlement.data()?.entitlement ?? 'free', createdAt: firstCreated(carry, week, createdAt), at, week });
    const used = (usage.data()?.used ?? 0) + (usage.data()?.reserved ?? 0) + carried;
    const spent = (ledger.data()?.callsReserved ?? 0) + (ledger.data()?.callsCompleted ?? 0);
    return {
      weeklyCap: cap,
      used: Math.min(used, cap),
      remaining: Math.max(0, cap - used),
      resetsAt: new Date(resetsAt).toISOString(),
      newAccount,
      paused: !settings.enabled || spent + provider.maxCallsPerSearch > settings.monthlyCallStop,
    };
  }

  // Before an account is deleted: adds this week's searches to what its email
  // already carries. The record goes when the week resets.
  async function carryOver(uid, carryKey) {
    if (!carryKey) return;
    const week = weekOf(now());
    const createdAt = await createdAtOf(uid);
    await retryTransient(() => db.runTransaction(async tx => {
      const [usage, carry] = await Promise.all([tx.get(weekRef(uid, week)), tx.get(carryRef(carryKey))]);
      const own = (usage.data()?.used ?? 0) + (usage.data()?.reserved ?? 0);
      if (!own) return;
      const since = firstCreated(carry, week, createdAt);
      tx.set(carryRef(carryKey), { weekKey: week.key, used: carriedIn(carry, week) + own,
        ...(since === null ? {} : { since: Timestamp.fromMillis(since) }),
        expiresAt: Timestamp.fromMillis(week.resetsAt) });
    }));
  }

  return { generateDeck, reconcile, allowance, carryOver, digest };
}

module.exports = { USAGE_WARNINGS, createGeneration, LEASE_MS };
