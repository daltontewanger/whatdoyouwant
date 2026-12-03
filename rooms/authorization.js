// Who may do what to a room. Kept free of Firebase imports so rules tests can
// exercise the same contract the callables enforce.
const REGISTERED_PROVIDERS = ['password', 'google.com', 'apple.com'];
// A room can be joined and started for LOBBY_MS after it is made. It lives on
// for AFTER_LOBBY_MS more (the 30-minute voting window and the half hour the
// deck is kept after it), so a room started at the last moment still gets its
// whole vote.
const LOBBY_MS = 8 * 3600000;
const AFTER_LOBBY_MS = 60 * 60000;

const lobbyOpen = (room, now) => room.expiresAt - AFTER_LOBBY_MS > now;

function isRegistered(identity) {
  return REGISTERED_PROVIDERS.includes(identity?.provider) && identity.emailVerified === true;
}

function authorize(action, identity, room, member, now = Date.now()) {
  if (typeof identity?.uid !== 'string' || !identity.uid.length) return false;
  if (action === 'create') return isRegistered(identity);
  if (!room || !Number.isFinite(room.expiresAt) || room.expiresAt <= now) return false;
  if (action === 'join') return room.status === 'lobby' && lobbyOpen(room, now);
  if (action === 'start') {
    return isRegistered(identity) && room.creator === identity.uid && member === true && room.status === 'lobby' &&
      lobbyOpen(room, now);
  }
  return false;
}

module.exports = { authorize, isRegistered, LOBBY_MS, AFTER_LOBBY_MS };
