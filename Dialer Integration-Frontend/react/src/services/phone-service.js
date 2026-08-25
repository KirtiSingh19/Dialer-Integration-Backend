/**
 * The SIP registration, held apart from any one component.
 *
 * WHY THIS IS A MODULE, NOT A COMPONENT
 *
 * The UserAgent, its WebSocket and any call in progress live here, at module
 * scope, outside the React tree. Components subscribe to the state; they never
 * own the connection. Navigating from Phone to Edit IVR unmounts the Phone UI
 * and detaches one listener — the call carries on.
 *
 * The usual instinct is to treat a connection opened "for" a component as that
 * component's to close. Here that instinct is the bug. The only things that may
 * end a registration are the Unregister button and the transport genuinely
 * dropping.
 *
 * NO CREDENTIALS ARE STORED
 *
 * The vanilla app was seven separate documents, so every navigation destroyed
 * this module and the registration with it. The workaround was to keep the SIP
 * password in sessionStorage and silently re-authenticate on each page load —
 * a real cost, since any script on the origin could read it.
 *
 * A single-page app removes the reason for it: the JavaScript context is never
 * torn down, so there is nothing to restore and nothing to remember. The
 * password now lives in a variable for as long as the connection does, and a
 * genuine browser reload asks for it again, as it should.
 *
 * WHY SessionManager AND NOT SimpleUser
 *
 * SimpleUser holds exactly one call, in a field called `session`, and refuses a
 * second outright:
 *
 *     if (this.session) { return Promise.reject(new Error("Session already exists.")); }
 *
 * Call waiting is precisely the case of holding two at once, so SimpleUser
 * cannot express it at any level of effort. What it wraps — SessionManager — is
 * already multi-session (`maxSimultaneousSessions` defaults to 2) and already
 * has hold, unhold and per-session media. So this module drops the wrapper and
 * uses what was underneath it all along. Same package, no new dependency, and
 * every export below kept its old signature so nothing upstream had to change.
 *
 * WHAT THIS STILL CANNOT DO
 *
 * A full browser reload (F5) ends the call and the registration. That is
 * correct — the page really is being destroyed — and it is the only case left.
 */

import { Web } from 'sip.js';

/**
 * The credentials backing the live registration, for as long as it lives.
 *
 * In memory only. Nothing is written to sessionStorage, localStorage or a
 * cookie, so nothing outlives the tab or is readable after a reload.
 */
let session = null;

/** True when an extension is registered, or being registered. */
export function hasSession() {
  return session !== null;
}

/** The live SIP.js SessionManager, or null. */
let manager = null;

/**
 * Every call this browser is party to, at most two.
 *
 * Each entry is `{ id, session, remote, direction, status, answeredAt, held }`.
 * An array rather than an `active` and a `waiting` field, because which call is
 * which changes when the user accepts a waiting call or swaps between them — and
 * two named slots whose meanings swap is exactly the shape that produces bugs
 * where the UI reports one call and the audio carries the other.
 */
let calls = [];

/** Distinguishes one call from the next, so a swap is visible to subscribers. */
let nextCallId = 1;

/** Last known state, so a component mounting mid-call paints the live call. */
let state = {
  status: 'idle',
  detail: '',
  extension: '',
  server: '',
  call: 'idle',
  remote: '',
  answeredAt: 0,
  callDirection: '',
  callId: 0,
  waiting: null,
  held: null,
};

/** Whoever wants telling when something changes — usually the Phone page. */
const listeners = new Set();

/** The element the far end is played through. Owned here, not by a component. */
let remoteAudio = null;

/* ==========================================================================
   Notification
   ========================================================================== */

export function subscribe(listener) {
  listeners.add(listener);
  listener(state); // Paint from what is already known, rather than from 'idle'.
  return () => listeners.delete(listener);
}

function emit(next) {
  state = { ...state, ...next };
  listeners.forEach((listener) => {
    try {
      listener(state);
    } catch (error) {
      console.error('[phone] listener failed', error);
    }
  });
}

/* ==========================================================================
   Which call is which
   ========================================================================== */

function entryFor(sipSession) {
  return calls.find((entry) => entry.session === sipSession) ?? null;
}

/**
 * The call the user is actually on.
 *
 * A call that is ringing while another is already up is a waiting call, not the
 * active one — so an established call is preferred. With only one call, that
 * single call is the active one whatever its status, which is what makes a plain
 * incoming call still render as "Incoming call from 9001".
 */
function activeEntry() {
  return (
    calls.find((entry) => !entry.held && entry.status !== 'ringing') ??
    calls.find((entry) => !entry.held) ??
    null
  );
}

/** A second call ringing while the first is up, or null. */
function waitingEntry() {
  return calls.length > 1 ? calls.find((entry) => entry.status === 'ringing') ?? null : null;
}

function heldEntry() {
  return calls.find((entry) => entry.held) ?? null;
}

/**
 * Recompute everything derived from `calls` and tell subscribers.
 *
 * One function rather than an emit() at each call site, so the published state
 * can never disagree with the call list — the bug that two hand-maintained
 * fields invite.
 */
function publish(extra = {}) {
  const active = activeEntry();
  const waiting = waitingEntry();
  const held = heldEntry();

  emit({
    call: active ? active.status : 'idle',
    remote: active?.remote ?? '',
    answeredAt: active?.answeredAt ?? 0,
    callDirection: active?.direction ?? '',
    // Changes when the *identity* of the active call changes, which a status of
    // 'active' either side of a swap does not. services/recorder.js watches it
    // so a swap ends one recording and begins another, rather than filing the
    // second conversation under the first caller's name.
    callId: active?.id ?? 0,
    waiting: waiting ? { remote: waiting.remote } : null,
    held: held ? { remote: held.remote } : null,
    ...extra,
  });
}

/**
 * Point the audio element at whichever call is active.
 *
 * SessionManager attaches each session's remote stream to the element it was
 * given, so with two calls up the last one to negotiate wins — which after a
 * swap is the wrong one. Re-pointing explicitly is cheaper and more predictable
 * than giving each call its own element and toggling muted flags.
 */
function focusAudio() {
  const active = activeEntry();
  const element = audioElement();
  if (!active || !manager) {
    element.srcObject = null;
    return;
  }
  const stream = manager.getRemoteMediaStream(active.session);
  if (stream && element.srcObject !== stream) element.srcObject = stream;
}

/* ==========================================================================
   The user agent
   ========================================================================== */

function audioElement() {
  if (remoteAudio) return remoteAudio;
  // Owned here rather than by the page, because the far end has to be audible on
  // whichever page happens to be open when a call is answered.
  remoteAudio = document.getElementById('phoneRemoteAudio');
  if (!remoteAudio) {
    remoteAudio = document.createElement('audio');
    remoteAudio.id = 'phoneRemoteAudio';
    remoteAudio.autoplay = true;
    remoteAudio.hidden = true;
    document.body.append(remoteAudio);
  }
  return remoteAudio;
}

/** Everything that can go wrong at the transport, said usefully. */
function describeTransportFailure(error, server) {
  const host = String(server).replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
  return (
    `Could not open a secure WebSocket to ${host}. ` +
    `If Asterisk uses a self-signed certificate, open https://${host}/httpstatus in a tab and ` +
    'accept the warning once, then try again. Otherwise check that http.conf has tlsenable=yes ' +
    'and that the port is reachable.' +
    (error?.message ? ` (${error.message})` : '')
  );
}

/** Build and connect a SessionManager for these credentials. */
async function start({ server, extension, password }, { silent = false } = {}) {
  const socket = `wss://${String(server).replace(/^wss?:\/\//, '').replace(/\/.*$/, '')}/ws`;
  const domain = String(server).replace(/^wss?:\/\//, '').replace(/:.*$/, '');

  emit({ status: 'connecting', detail: silent ? 'Restoring session…' : `Connecting to ${socket}`, extension, server });

  manager = new Web.SessionManager(socket, {
    aor: `sip:${extension}@${domain}`,
    media: { remote: { audio: audioElement() } },
    // Two: the call in progress and the one waiting. Left at the library default
    // rather than raised — a third call has nowhere to appear in this UI, and
    // SessionManager rejecting it with 486 is exactly what should happen.
    maxSimultaneousSessions: 2,
    userAgentOptions: {
      authorizationUsername: extension,
      authorizationPassword: password,
      displayName: extension,
      transportOptions: { server: socket },
    },
  });

  manager.delegate = {
    // Fires for both directions, and before onCallReceived. Every call is
    // recorded as outbound here and corrected below if an INVITE arrives for it,
    // which avoids having to tell an Inviter from an Invitation by its shape.
    onCallCreated: (sipSession) => {
      if (entryFor(sipSession)) return;
      calls.push({
        id: nextCallId++,
        session: sipSession,
        remote: sipSession.remoteIdentity?.uri?.user ?? 'unknown',
        direction: 'outbound',
        status: 'outgoing',
        answeredAt: 0,
        held: false,
      });
      publish();
    },

    onCallReceived: (sipSession) => {
      const entry = entryFor(sipSession);
      if (!entry) return;
      entry.direction = 'inbound';
      entry.status = 'ringing';
      publish();
    },

    onCallAnswered: (sipSession) => {
      const entry = entryFor(sipSession);
      if (!entry) return;
      entry.status = 'active';
      entry.answeredAt = Date.now();
      focusAudio();
      publish();
    },

    onCallHangup: (sipSession) => {
      calls = calls.filter((entry) => entry.session !== sipSession);
      // Losing the call you were talking on while another sits on hold should
      // leave you on that one rather than on nothing. Asterisk is not told to
      // unhold here — the re-INVITE is what actually restores the audio.
      const survivor = calls[0];
      if (survivor?.held) {
        manager?.unhold(survivor.session).catch((error) => {
          console.warn('[phone] could not resume the held call', error);
        });
      }
      focusAudio();
      publish();
    },

    onCallHold: (sipSession, held) => {
      const entry = entryFor(sipSession);
      if (!entry) return;
      entry.held = held;
      focusAudio();
      publish();
    },

    onRegistered: () => emit({ status: 'registered', detail: `${extension} @ ${domain}` }),
    onUnregistered: () => emit({ status: 'idle', detail: '' }),
    onServerDisconnect: (error) => {
      emit({ status: 'failed', detail: describeTransportFailure(error, server) });
    },
  };

  await manager.connect();
  await manager.register();
  return manager;
}

/* ==========================================================================
   What the Phone page calls
   ========================================================================== */

export async function register({ server, extension, password }) {
  await stop();

  if (!window.isSecureContext) {
    // Without a microphone a registration could receive a call it can never
    // answer, which is worse than refusing to register at all.
    const detail =
      `This page is open at ${window.location.origin}, which the browser does not treat as a ` +
      'secure context, so it will not grant microphone access.';
    emit({ status: 'failed', detail });
    return { ok: false, message: detail };
  }

  try {
    await start({ server, extension, password });
    session = { server, extension, password };
    return { ok: true };
  } catch (error) {
    console.error('[phone] registration failed', error);
    manager = null;
    session = null;
    const detail = describeTransportFailure(error, server);
    emit({ status: 'failed', detail });
    return { ok: false, message: detail };
  }
}

/**
 * Kept for the app shell to call on start-up.
 *
 * There is nothing to resume any more: in a single-page app the module is never
 * torn down, so a registration either still exists in memory or was genuinely
 * ended. It stays as a no-op rather than being deleted so App.jsx does not need
 * to care, and so the shape is here if a deliberate "remember me" is ever added.
 */
export async function resume() {
  return hasSession();
}

/** Tear down the user agent without forgetting the credentials. */
async function stop() {
  if (!manager) return;
  try {
    await manager.disconnect();
  } catch (error) {
    console.warn('[phone] disconnect failed', error);
  }
  manager = null;
  calls = [];
}

/** The only thing that ends a registration for good. */
export async function unregister() {
  // Forget the credentials as well as dropping the connection, so nothing is
  // left in memory that could re-register without the user asking.
  session = null;
  try {
    await manager?.unregister();
  } catch (error) {
    console.warn('[phone] unregister failed', error);
  }
  await stop();
  emit({
    status: 'idle',
    detail: '',
    call: 'idle',
    remote: '',
    callId: 0,
    waiting: null,
    held: null,
  });
}

/* ==========================================================================
   Call control — thin passthroughs, so the page never holds the UserAgent
   ========================================================================== */

export function current() {
  return state;
}

export function isRegistered() {
  return state.status === 'registered';
}

export async function call(target, server) {
  const domain = String(server).replace(/^wss?:\/\//, '').replace(/:.*$/, '');
  try {
    await manager.call(`sip:${target}@${domain}`);
  } catch (error) {
    publish();
    throw error;
  }
}

/**
 * The two halves of the live call.
 *
 * Exposed so services/recorder.js can mix them; nothing else should reach in
 * here. Null unless a call is up. Both follow the *active* call, so a recording
 * started after a swap captures the conversation actually being had.
 */
export const localStream = () => {
  const active = activeEntry();
  return active && manager ? manager.getLocalMediaStream(active.session) ?? null : null;
};
export const remoteStream = () => {
  const active = activeEntry();
  return active && manager ? manager.getRemoteMediaStream(active.session) ?? null : null;
};

/** Answer the only incoming call. Call waiting has its own verb below. */
export const answer = () => {
  const entry = activeEntry();
  return entry ? manager?.answer(entry.session) : undefined;
};

export const decline = () => {
  const entry = activeEntry();
  return entry ? manager?.decline(entry.session) : undefined;
};

export const hangup = () => {
  const entry = activeEntry();
  return entry ? manager?.hangup(entry.session) : undefined;
};

export const mute = () => {
  const entry = activeEntry();
  if (entry) manager?.mute(entry.session);
};

export const unmute = () => {
  const entry = activeEntry();
  if (entry) manager?.unmute(entry.session);
};

/* ==========================================================================
   Call waiting
   ========================================================================== */

/**
 * Take the waiting call, putting the current one on hold.
 *
 * The hold is awaited before answering. Both directions of audio would otherwise
 * be live at once for as long as the re-INVITE took, which the person on the
 * first call hears as the beginning of the second conversation.
 *
 * A hold that fails is not allowed to block the answer — being on two unheld
 * calls is poor, but dropping an incoming call because a re-INVITE was refused
 * is worse, and the caller has no idea why nothing happened.
 */
export async function acceptWaiting() {
  const waiting = waitingEntry();
  const active = activeEntry();
  if (!waiting || !manager) return;

  if (active) {
    try {
      await manager.hold(active.session);
    } catch (error) {
      console.warn('[phone] could not hold the current call', error);
    }
  }
  await manager.answer(waiting.session);
}

/**
 * Refuse the waiting call, leaving the current one alone.
 *
 * Sends a normal SIP rejection, so Asterisk sees the Dial() fail and sends the
 * caller to the busy prompt — the same path a call that was never answered
 * takes. Nothing here plays anything to anybody; the dialplan owns that.
 */
export async function rejectWaiting() {
  const waiting = waitingEntry();
  if (!waiting || !manager) return;
  await manager.decline(waiting.session);
}

/**
 * Swap which of two established calls is live.
 *
 * Unholds first and holds second, because the reverse order leaves a moment with
 * neither call live — heard as a gap by both parties.
 */
export async function swap() {
  const active = activeEntry();
  const held = heldEntry();
  if (!active || !held || !manager) return;

  try {
    await manager.unhold(held.session);
    await manager.hold(active.session);
  } catch (error) {
    console.warn('[phone] swap failed', error);
  }
  focusAudio();
}

/**
 * Send one DTMF digit to the far end.
 *
 * Over RTP (RFC 4733) first, falling back to SIP INFO.
 *
 * SimpleUser.sendDTMF() sent an INFO request with content type
 * application/dtmf-relay — its own docs said so. But PJSIP endpoints default to
 * `dtmf_mode = rfc4733`, and `webrtc = yes` does not change that, so Asterisk is
 * listening for telephone-events in the RTP stream and silently discards the
 * INFO. The digit never arrives, Read() times out, and the IVR appears dead.
 *
 * The Web session description handler exposes sendDtmf(), which drives the
 * browser's own RTCDTMFSender and emits RFC 4733 — exactly what Asterisk expects
 * by default. That is the primary path here.
 *
 * INFO is kept as a fallback rather than deleted: an endpoint deliberately set to
 * `dtmf_mode = info` would only accept that, and RTCDTMFSender is unavailable
 * until media is flowing. Trying the standard path first and INFO second means
 * both configurations work without anyone editing pjsip.conf.
 *
 * @param {string} key A single DTMF character: 0-9, * or #.
 * @returns {Promise<boolean>} Whether the digit was handed to a transport.
 */
export async function sendDTMF(key) {
  const active = activeEntry();
  if (!active) return false;

  // RFC 4733 over RTP — what an unconfigured PJSIP endpoint expects.
  const handler = active.session.sessionDescriptionHandler;
  if (typeof handler?.sendDtmf === 'function') {
    try {
      if (handler.sendDtmf(key)) return true;
    } catch (error) {
      console.warn('[phone] RFC 4733 DTMF failed, falling back to SIP INFO', error);
    }
  }

  // SIP INFO — for endpoints explicitly set to dtmf_mode = info.
  try {
    await manager.sendDTMF(active.session, key);
    return true;
  } catch (error) {
    console.warn('[phone] SIP INFO DTMF failed', error);
    return false;
  }
}
