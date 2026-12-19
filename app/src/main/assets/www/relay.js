// relay.js — wands reached over the network, for devices whose own Bluetooth
// cannot see them.
//
// The Magic Caster Wand answers BLE on a rotating random address. Android 9 has
// no way to address a random-address peripheral (getRemoteLeDevice arrived in
// API 31), and a Meta Portal's Bluetooth stack cannot even scan, so a Portal can
// never connect to a wand by itself. relay/wand_relay.py runs on a machine that
// can, keeps the link, and forwards packets as JSON events — the same shape the
// Android bridge sends — so everything downstream is unchanged.
//
// The link is meant to stay up for days. It reconnects by itself, notices a
// socket that has gone quiet without closing, and can be given several
// addresses for the same relay (USB-forwarded first, Wi-Fi second) to fall
// back between.

import { bytesToHex } from './native-wand.js';

const PING_MS = 4000; // how often the relay is asked whether it is still there
const DEAD_MS = 12000; // an unanswered ping this old means the socket is gone, whatever it claims
const CONNECT_MS = 5000; // an address that hasn't opened by now is skipped
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 8000;
const GRACE_MS = 6000; // wands outlive a relay blip this long before their avatars leave

/**
 * @param spec one relay address (ws://host:port), or several separated by commas
 * @param deliver called with each event from the relay
 * @returns the transport for NativeWand: { write(id, bytes), disconnect(id) }
 */
export function startRelay(spec, deliver) {
  const urls = spec.split(',').map((u) => u.trim()).filter(Boolean);
  let ws = null;
  let at = 0; // which address is being tried
  let retryMs = RETRY_MIN_MS;
  let retryTimer = 0;
  let graceTimer = 0;
  let answersPings = false; // set by the relay's hello; older relays stay silent
  let pingSentAt = 0; // 0 when no ping is outstanding
  const live = new Set(); // wand ids the relay has announced
  const stats = { connected: false, url: urls[0] ?? '', messages: 0, lastAt: 0, drops: 0, rttMs: null };
  window.__relayStats = stats;

  const send = (msg) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  /** Wands the relay no longer has: their avatars leave. */
  function forget(ids) {
    for (const id of ids) {
      live.delete(id);
      deliver({ type: 'disconnected', id });
    }
  }

  function open() {
    if (!urls.length) return;
    const url = urls[at % urls.length];
    stats.url = url;
    let sock;
    try {
      sock = new WebSocket(url);
    } catch (err) {
      console.log(`relay: bad address ${url}: ${err}`);
      at++;
      retryTimer = setTimeout(open, retryMs);
      return;
    }
    ws = sock;
    const connectTimer = setTimeout(() => {
      if (ws === sock && sock.readyState === WebSocket.CONNECTING) dropped(sock, 'no answer');
    }, CONNECT_MS);

    sock.onopen = () => {
      clearTimeout(connectTimer);
      if (ws !== sock) return;
      stats.connected = true;
      stats.lastAt = performance.now();
      retryMs = RETRY_MIN_MS;
      pingSentAt = 0;
      answersPings = false;
      deliver({ type: 'status', code: 'relay', text: 'Relay connected' });
    };

    sock.onmessage = (e) => {
      if (ws !== sock) return;
      let ev;
      try {
        ev = JSON.parse(e.data);
      } catch {
        return;
      }
      stats.messages++;
      stats.lastAt = performance.now();
      pingSentAt = 0; // anything at all proves the socket is alive
      switch (ev.type) {
        case 'hello': {
          // The relay's list of wands it holds right now. Anything this page
          // still shows that is not on it went away while the link was down.
          answersPings = true;
          clearTimeout(graceTimer);
          const held = new Set(ev.wands || []);
          forget([...live].filter((id) => !held.has(id)));
          return;
        }
        case 'pong':
          if (typeof ev.t === 'number') stats.rttMs = Math.max(0, Math.round(performance.now() - ev.t));
          return;
        case 'found':
        case 'connected':
          live.add(ev.id);
          break;
        case 'disconnected':
          live.delete(ev.id);
          break;
      }
      deliver(ev);
    };

    sock.onclose = (e) => {
      clearTimeout(connectTimer);
      dropped(sock, `closed ${e.code}`);
    };
    sock.onerror = () => {}; // onclose follows and does the work
  }

  function dropped(sock, why) {
    if (ws !== sock) return; // already handled
    ws = null;
    const wasUp = stats.connected;
    stats.connected = false;
    pingSentAt = 0;
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    try { sock.close(); } catch { /* already closed */ }
    console.log(`relay ${stats.url} ${why}`);
    if (wasUp) {
      stats.drops++;
      // The wands are still linked to the relay host, so give it a moment to
      // come back before their avatars leave. hello settles it on return.
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => forget([...live]), GRACE_MS);
    } else {
      at++; // this address never answered: try the next one
    }
    deliver({ type: 'status', code: 'relay-lost', text: 'Looking for the wand relay…' });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(open, retryMs);
    retryMs = Math.min(RETRY_MAX_MS, Math.round(retryMs * 1.6));
  }

  // Heartbeat. A phone that leaves Wi-Fi or a PC that sleeps leaves the socket
  // "open" for minutes; an unanswered ping finds out in seconds.
  setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (answersPings && pingSentAt && now - pingSentAt > DEAD_MS) {
      dropped(ws, 'went silent');
      return;
    }
    if (!pingSentAt) pingSentAt = now;
    send({ type: 'ping', t: Math.round(now) });
  }, PING_MS);

  open();

  return {
    write: (id, bytes) => send({ type: 'write', id, hex: bytesToHex(bytes) }),
    disconnect: (id) => send({ type: 'disconnect', id }),
  };
}
