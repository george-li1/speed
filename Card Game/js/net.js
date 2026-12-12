// Peer-to-peer rooms using PeerJS (WebRTC). No game server needed.
//
// The host's browser owns the real game state and checks every move.
// The guest sends actions and receives their own view back.
//
// Fairness: the guest sees changes ~half an RTT late and her moves arrive
// ~half an RTT late, so she is about one round trip behind. The host's own
// moves are therefore held for one measured RTT before being applied.

// Bump when host and guest code would no longer understand each other.
// Players on different versions are told to refresh.
export const PROTOCOL_VERSION = 2;

const PEER_PREFIX = 'gf-cardgame-v1-'; // namespaces our codes on the public PeerJS broker
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const PING_MS = 2000;
// A browser that closes or loses its tab often doesn't close the WebRTC link, so the
// other side never gets 'close'. Pings flow every PING_MS while both are there, so this
// much silence means the other player is gone.
const SILENCE_MS = 10000;
const MAX_FAIRNESS_DELAY_MS = 300;
const JOIN_TIMEOUT_MS = 15000;
const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 10000];

export function randomCode(len = 4) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return s;
}

export function normalizeCode(code) {
  return code.trim().toUpperCase();
}

export const NAME_MAX = 16;

// Names come from the other player's browser, so treat them as untrusted text:
// strip control and invisible/direction-changing characters, collapse spaces,
// cap the length. (The UI also only ever inserts names with textContent.)
export function cleanName(name, fallback = 'Player') {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, NAME_MAX).join('').trim() || fallback;
}

// A random id this browser keeps, so a guest who refreshes is recognised as
// the same player rather than a stranger trying to join a full room.
export function playerToken() {
  let t = localStorage.getItem('speed.playerToken');
  if (!t) {
    t = crypto.randomUUID?.() ?? String(Math.random()).slice(2) + Date.now();
    localStorage.setItem('speed.playerToken', t);
  }
  return t;
}

const isMessage = (msg) => msg !== null && typeof msg === 'object' && typeof msg.t === 'string';

function newPeer(id) {
  // global Peer comes from the PeerJS <script> tag
  return new Promise((resolve, reject) => {
    if (typeof Peer === 'undefined') return reject(new Error('Online play needs an internet connection (PeerJS did not load)'));
    const peer = id ? new Peer(id) : new Peer();
    const onError = (err) => { peer.destroy(); reject(err); };
    peer.once('open', () => { peer.off('error', onError); resolve(peer); });
    peer.once('error', onError);
  });
}

// Keep the link to the matchmaking broker alive, backing off instead of retrying in a tight loop.
function keepBrokerAlive(peer) {
  let attempt = 0;
  peer.on('open', () => (attempt = 0));
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    const wait = RECONNECT_BACKOFF_MS[Math.min(attempt++, RECONNECT_BACKOFF_MS.length - 1)];
    setTimeout(() => !peer.destroyed && peer.disconnected && peer.reconnect(), wait);
  });
}

export class HostSession {
  // game: a game module (e.g. speed.js). handlers: { onView, onStatus, onReject, onLatency, onNames }
  constructor(game, handlers, myName) {
    this.game = game;
    this.h = handlers;
    this.myName = cleanName(myName);
    this.peerName = null;
    this.guestToken = null;
    this.state = null;
    this.conn = null;
    this.rtt = 0;
    this.fairness = true;
    this.nextDue = 0; // keeps delayed host moves in the order they were made
    this.queue = [];
    this.queueTimer = null;
  }

  async start() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomCode();
      try {
        this.peer = await newPeer(PEER_PREFIX + code);
        this.code = code;
        break;
      } catch (err) {
        if (err.type !== 'unavailable-id') throw err; // code taken: try another
      }
    }
    if (!this.peer) throw new Error('Could not get a room code');

    this.peer.on('connection', (conn) => this.#onConnection(conn));
    keepBrokerAlive(this.peer);
    this.h.onStatus(`Room code: ${this.code} — waiting for player 2…`);
    return this.code;
  }

  #onConnection(conn) {
    const token = conn.metadata?.token;
    const sameGuest = token && token === this.guestToken;

    if (this.conn?.open && !sameGuest) {
      conn.on('open', () => { conn.send({ t: 'full' }); setTimeout(() => conn.close(), 500); });
      return;
    }
    // A new connection from the same guest (e.g. they refreshed) replaces the old one,
    // even if the old one hasn't noticed it's dead yet.
    const old = this.conn;
    this.conn = conn;
    this.guestToken = token ?? null;
    if (old && old !== conn) old.close();

    conn.on('open', () => {
      if (this.conn !== conn) return;
      // Keep an existing game if the guest is just reconnecting.
      if (!this.state) this.state = this.game.createGame();
      conn.send({ t: 'hello', name: this.myName, version: PROTOCOL_VERSION });
      this.h.onStatus(`Player 2 connected (room ${this.code})`);
      this.#broadcast();
      this.#startPinging();
    });
    conn.on('data', (msg) => {
      if (this.conn !== conn) return;
      this.lastHeard = performance.now();
      if (isMessage(msg)) this.#onMessage(msg);
    });
    conn.on('close', () => this.#lost(conn));
  }

  // The guest left: their link closed, or went silent. The game is kept so they can rejoin.
  #lost(conn) {
    if (this.conn !== conn) return; // an old, replaced connection: ignore
    this.conn = null; // frees the seat for the guest's rejoin (or anyone, if they never come back)
    clearInterval(this.pingTimer);
    conn.close();
    this.h.onStatus(`${this.peerName ?? 'Player 2'} disconnected — they can rejoin with code ${this.code}`);
  }

  #startPinging() {
    clearInterval(this.pingTimer);
    const conn = this.conn;
    this.lastHeard = performance.now();
    const ping = () => {
      if (performance.now() - this.lastHeard > (this.silenceMs ?? SILENCE_MS)) return this.#lost(conn);
      if (conn.open) conn.send({ t: 'ping', ts: performance.now() });
    };
    ping();
    this.pingTimer = setInterval(ping, Math.min(PING_MS, (this.silenceMs ?? SILENCE_MS) / 2));
  }

  #onMessage(msg) {
    if (msg.t === 'pong') {
      const sample = performance.now() - msg.ts;
      if (!Number.isFinite(sample) || sample < 0) return;
      this.rtt = this.rtt ? this.rtt * 0.7 + sample * 0.3 : sample; // smoothed
      this.h.onLatency?.(Math.round(this.rtt), Math.round(this.fairnessDelay()));
    } else if (msg.t === 'action') {
      this.#apply(1, msg.action);
    } else if (msg.t === 'hello') {
      this.peerName = cleanName(msg.name, 'Player 2');
      this.h.onNames?.(this.peerName);
      if (msg.version !== PROTOCOL_VERSION) this.h.onVersionMismatch?.();
    }
  }

  fairnessDelay() {
    return this.fairness ? Math.min(this.rtt, MAX_FAIRNESS_DELAY_MS) : 0;
  }

  // Host's own move: held for one RTT so both players have the same reaction window.
  // Moves wait in one queue and are applied strictly in the order they were made,
  // even if the delay shrinks in between. (Separate timers can't guarantee that:
  // browsers round timer delays, so two moves due at the same moment may swap.)
  act(action) {
    if (!this.state) return;
    const due = Math.max(performance.now() + this.fairnessDelay(), this.nextDue);
    this.nextDue = due;
    this.queue.push({ action, due });
    this.#pumpQueue();
  }

  #pumpQueue() {
    if (this.queueTimer || !this.queue.length) return;
    this.queueTimer = setTimeout(() => {
      this.queueTimer = null;
      const now = performance.now();
      while (this.queue.length && this.queue[0].due <= now + 1) this.#apply(0, this.queue.shift().action);
      this.#pumpQueue();
    }, Math.max(0, this.queue[0].due - performance.now()));
  }

  #apply(player, action) {
    const res = this.game.applyAction(this.state, player, action);
    if (!res.ok) {
      if (player === 0) this.h.onReject(res.error);
      else this.conn?.send({ t: 'reject', error: res.error });
      return;
    }
    this.#broadcast(res.event);
  }

  #broadcast(event) {
    this.h.onView(this.game.viewFor(this.state, 0), event);
    if (this.conn?.open) this.conn.send({ t: 'view', view: this.game.viewFor(this.state, 1), event });
  }
}

export class GuestSession {
  // token: identifies this browser across refreshes (tests pass their own to act as different browsers)
  constructor(handlers, myName, token = playerToken()) {
    this.h = handlers;
    this.myName = cleanName(myName);
    this.token = token;
  }

  async join(code) {
    code = normalizeCode(code);
    this.peer = await newPeer();
    keepBrokerAlive(this.peer);
    return new Promise((resolve, reject) => {
      const conn = this.peer.connect(PEER_PREFIX + code, { reliable: true, metadata: { token: this.token } });
      this.conn = conn;
      let settled = false; // join() has resolved or rejected
      let joined = false;  // ...and it resolved: the host accepted us
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.peer.off('error', fail);
        this.peer.destroy();
        if (err?.type === 'peer-unavailable') reject(new Error(`No room with code ${code}`));
        else reject(err instanceof Error ? err : new Error(String(err?.message ?? err)));
      };
      // Without this, a blocked connection would leave "Connecting…" on screen forever.
      const timer = setTimeout(
        () => fail(new Error('Couldn’t connect. Check you’re both online and the code is right, then try again.')),
        this.joinTimeoutMs ?? JOIN_TIMEOUT_MS,
      );
      this.peer.on('error', fail);
      // The link opening isn't enough: the room may be full. Joining succeeds only
      // when the host greets us, and fails cleanly if it turns us away instead.
      conn.on('open', () => {
        if (!settled) conn.send({ t: 'hello', name: this.myName, version: PROTOCOL_VERSION });
      });
      // Once in, the host pings every few seconds; if it goes quiet, it has gone.
      let lastHeard = 0;
      let lostReported = false;
      const lost = () => {
        if (lostReported) return;
        lostReported = true;
        clearInterval(this.watchTimer);
        if (this.conn === conn) this.conn = null; // further moves say "Not connected"
        conn.close();
        this.h.onStatus('Lost connection to host — rejoin with the same code');
      };
      conn.on('data', (msg) => {
        lastHeard = performance.now();
        if (!isMessage(msg)) return;
        if (msg.t === 'full') return fail(new Error(`Room ${code} already has two players`));
        if (msg.t === 'ping') conn.send({ t: 'pong', ts: msg.ts });
        else if (msg.t === 'hello') {
          if (!settled) {
            settled = joined = true;
            clearTimeout(timer);
            this.peer.off('error', fail);
            this.h.onStatus(`Joined room ${code}`);
            const silenceMs = this.silenceMs ?? SILENCE_MS;
            clearInterval(this.watchTimer);
            this.watchTimer = setInterval(() => {
              if (performance.now() - lastHeard > silenceMs) lost();
            }, Math.min(1000, silenceMs / 4));
            resolve();
          }
          this.peerName = cleanName(msg.name, 'Host');
          this.h.onNames?.(this.peerName);
          if (msg.version !== PROTOCOL_VERSION) this.h.onVersionMismatch?.();
        }
        else if (msg.t === 'view') this.h.onView(msg.view, msg.event);
        else if (msg.t === 'reject') this.h.onReject(String(msg.error ?? 'Move rejected'));
      });
      conn.on('close', () => {
        if (joined) lost();
        else fail(new Error('The host closed the connection — check the code and try again'));
      });
    });
  }

  // Returns false if the move couldn't be sent, so the UI doesn't wait for an answer that won't come.
  act(action) {
    if (!this.conn?.open) {
      this.h.onReject('Not connected — rejoin with the same code');
      return false;
    }
    this.conn.send({ t: 'action', action });
    return true;
  }
}
