'use strict';

/* ============================================================
   Configuration
   ============================================================ */

const CONFIG = {
  maxPeople: 4,
  peerPrefix: 'studysession',
  // Used for NAT discovery (STUN) and relaying (TURN). A personal TURN server
  // can be added in Settings without editing this file.
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ],
  pingMs: 4000,
  peerTimeoutMs: 15000,   // silence before a link counts as lost
  giveUpMs: 30000,        // reconnecting time before someone is removed
  dialTimeoutMs: 15000,
  mediaTimeoutMs: 12000,
  maxTries: 4,
  maxCards: 200,
};

/* ============================================================
   Small helpers
   ============================================================ */

const $ = (id) => document.getElementById(id);

const store = {
  get(key, fallback, area = 'localStorage') {
    try { return JSON.parse(window[area].getItem('study:' + key)) ?? fallback; }
    catch { return fallback; }
  },
  set(key, value, area = 'localStorage') {
    try { window[area].setItem('study:' + key, JSON.stringify(value)); }
    catch { /* storage full or blocked: the app still works for this visit */ }
  },
};

function randomId(length) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 symbols
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => alphabet[b % 32]).join('');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const icon = (button, name) => button.querySelector('use').setAttribute('href', '#i-' + name);

function toast(text, ms = 5000) {
  const box = $('toasts');
  while (box.children.length >= 3) box.firstChild.remove();
  const node = el('div', 'toast', text);
  box.append(node);
  setTimeout(() => node.remove(), ms);
}

/* ============================================================
   Message validation
   Every incoming message passes through here. A validator returns
   a clean copy with only known fields, or null to reject.
   ============================================================ */

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isId = (v) => typeof v === 'string' && /^[a-z0-9]{1,16}$/.test(v);
const isAuthor = (v) => v === '' || isId(v);
const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const cleanName = (v) => (typeof v === 'string' ? v : '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 24);
const isVersion = (v) => Array.isArray(v) && v.length === 3 &&
  isInt(v[0], 0, 1e9) && isAuthor(v[1]) && isInt(v[2], 0, 1e6);

const cleanMedia = (m) => (m && typeof m === 'object'
  ? { mic: m.mic === true, cam: m.cam === true, screen: m.screen === true } : null);

function cleanCard(c) {
  if (!c || typeof c !== 'object' || !isId(c.id) || !isInt(c.rev, 1, 1e9) || !isAuthor(c.by)) return null;
  const base = { id: c.id, rev: c.rev, by: c.by };
  if (c.del === true) return { ...base, del: true };
  return isText(c.q, 300) && isText(c.a, 600) ? { ...base, q: c.q, a: c.a } : null;
}

const validators = {
  hello(m) {
    const name = cleanName(m.name), media = cleanMedia(m.media);
    return isId(m.sid) && name && media ? { sid: m.sid, name, media } : null;
  },
  media(m) { const media = cleanMedia(m.media); return media && { media }; },
  chat: (m) => (isText(m.text, 1000) ? { text: m.text.trim() } : null),
  timer(m) {
    return ['focus', 'break'].includes(m.phase) && typeof m.running === 'boolean' &&
      isInt(m.focus, 1, 180) && isInt(m.brk, 1, 60) && isInt(m.remaining, 0, 180 * 60000) &&
      isInt(m.done, 0, 1e6) && isVersion(m.ver)
      ? { phase: m.phase, running: m.running, focus: m.focus, brk: m.brk, remaining: m.remaining, done: m.done, ver: m.ver }
      : null;
  },
  mode: (m) => (['focus', 'collab'].includes(m.mode) && isVersion(m.ver) ? { mode: m.mode, ver: m.ver } : null),
  card(m) { const card = cleanCard(m.card); return card && { card }; },
  ping(m) {
    return Number.isFinite(m.ts) && Array.isArray(m.peers) && m.peers.length <= CONFIG.maxPeople &&
      m.peers.every((s) => isInt(s, 0, CONFIG.maxPeople - 1)) &&
      isVersion(m.timer) && isVersion(m.mode) && typeof m.cards === 'string'
      ? { ts: m.ts, peers: m.peers, timer: m.timer, mode: m.mode, cards: m.cards } : null;
  },
  pong: (m) => (Number.isFinite(m.ts) ? { ts: m.ts } : null),
  callme: () => ({}),
  bye: () => ({}),
};

function parseMessage(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.t !== 'string' || !Object.hasOwn(validators, raw.t)) return null;
  const clean = validators[raw.t](raw);
  return clean && { t: raw.t, ...clean };
}

/* ============================================================
   Session state
   ============================================================ */

let S = null;          // the current room session, or null in the lobby
let joining = false;

const media = { mic: null, cam: null, screen: null, micOn: false };
let audioCtx = null;
let blank = null;      // silent audio + black video used when a source is off

const peerId = (slot) => `${CONFIG.peerPrefix}-${S.room}-${slot}`;
function slotOf(id) {
  const prefix = `${CONFIG.peerPrefix}-${S.room}-`;
  const slot = typeof id === 'string' && id.startsWith(prefix) ? Number(id.slice(prefix.length)) : NaN;
  return isInt(slot, 0, CONFIG.maxPeople - 1) && slot !== S.slot ? slot : -1;
}

/* ============================================================
   Joining: claim one of four fixed peer IDs for the room.
   The PeerJS server guarantees IDs are unique, so this gives us
   discovery and a size limit without a host or a database.
   ============================================================ */

function iceServers() {
  const turn = store.get('turn', null);
  return turn?.url
    ? [...CONFIG.iceServers, { urls: turn.url, username: turn.user || '', credential: turn.pass || '' }]
    : CONFIG.iceServers;
}

function openPeer(id) {
  return new Promise((resolve, reject) => {
    const peer = new Peer(id, { debug: 0, config: { iceServers: iceServers() } });
    const finish = (fn, value) => {
      clearTimeout(timer);
      peer.off('open', onOpen);
      peer.off('error', onError);
      fn(value);
    };
    const onOpen = () => finish(resolve, peer);
    const onError = (err) => { peer.on('error', () => {}); peer.destroy(); finish(reject, err); };
    const timer = setTimeout(() => onError({ type: 'timeout' }), 15000);
    peer.on('open', onOpen);
    peer.on('error', onError);
  });
}

async function claimSlot(session) {
  const taken = [];
  for (let slot = 0; slot < CONFIG.maxPeople; slot++) {
    try {
      const peer = await openPeer(`${CONFIG.peerPrefix}-${session.room}-${slot}`);
      return { peer, slot, taken };
    } catch (err) {
      if (err.type !== 'unavailable-id') throw err;
      taken.push(slot);
    }
  }
  throw { type: 'room-full' };
}

function describeJoinError(err) {
  switch (err?.type) {
    case 'room-full': return 'This room already has four people. If someone just lost their connection, try again in a minute.';
    case 'browser-incompatible': return 'This browser does not support WebRTC. Try a current version of Chrome, Edge, Firefox or Safari.';
    case 'timeout': case 'network': case 'socket-error': case 'socket-closed': case 'server-error':
      return 'Could not reach the connection server. Check your internet connection and try again.';
    case 'ssl-unavailable': return 'The connection server does not support a secure connection.';
    default: return `Could not join the room (${err?.type || err?.message || 'unknown error'}). Try again.`;
  }
}

async function join(room, created) {
  if (joining || S) return;
  const name = cleanName($('nickname').value);
  if (!name) { lobbyError('Enter a nickname first.'); $('nickname').focus(); return; }
  if (!window.Peer) return lobbyError('PeerJS could not be loaded. Check your connection or content blocker, then reload the page.');
  if (!window.RTCPeerConnection) return lobbyError(describeJoinError({ type: 'browser-incompatible' }));

  joining = true;
  lobbyError('');
  $('mainAction').disabled = $('joinCodeBtn').disabled = true;
  $('mainAction').textContent = 'Connecting…';
  store.set('nickname', name);

  try {
    const session = {
      room, name,
      sid: randomId(12),       // identifies this visit; a reload gets a new one
      peer: null, slot: -1,
      links: new Map(),        // slot -> connected or reconnecting participant
      dials: new Map(),        // slot -> outgoing connection not yet established
      wanted: new Map(),       // slot -> { tries, at } people we should connect to
      earlyCalls: new Map(),   // slot -> call that arrived before its data link
      cards: loadCards(room),
      signalDown: false, restarting: false,
      lastTick: Date.now(),
    };
    makeBlankTracks();         // inside the click, so audio is allowed to start
    const claim = await claimSlot(session);
    S = session;
    restoreShared(created);
    history.replaceState(null, '', '#room=' + room);
    showRoom();
    usePeer(claim);
    S.ticker = setInterval(tick, 1000);
    S.pinger = setInterval(sendPings, CONFIG.pingMs);
    note(created ? 'Room created. Copy the invite link to bring your friends in.' : 'You joined the room.');
  } catch (err) {
    if (S) leave();
    dropBlankTracks();
    lobbyError(describeJoinError(err));
  } finally {
    joining = false;
    renderLobby();
  }
}

/* Attach handlers to a freshly claimed peer and dial everyone else. */
function usePeer({ peer, slot, taken }) {
  const session = S;
  const active = (fn) => (...args) => { if (S === session && S.peer === peer) fn(...args); };
  S.peer = peer;
  S.slot = slot;
  S.signalDown = false;

  peer.on('open', active(() => { S.signalDown = false; renderBanner(); }));
  peer.on('disconnected', active(() => { S.signalDown = true; renderBanner(); }));
  peer.on('connection', active(onIncomingData));
  peer.on('call', active(onIncomingCall));
  peer.on('error', active((err) => {
    if (err.type === 'peer-unavailable') {
      const gone = slotOf(String(err.message).split(' ').pop());
      if (gone >= 0) {
        endDial(gone);
        if (!S.links.has(gone)) S.wanted.delete(gone); // empty seat, nothing to retry
      }
    } else if (err.type === 'unavailable-id') {
      restartPeer(); // our seat was given away while we were offline
    } else {
      console.warn('Peer error:', err.type, err.message);
    }
  }));

  for (const s of taken) S.wanted.set(s, { tries: 0, at: 0 });
  for (let s = 0; s < CONFIG.maxPeople; s++) if (s !== slot) dial(s);
  renderPeople();
  renderBanner();
}

async function restartPeer() {
  const session = S;
  if (session.restarting) return;
  session.restarting = true;
  session.signalDown = true;
  const old = session.peer;
  session.peer = null;
  for (const slot of [...session.dials.keys()]) endDial(slot);
  for (const link of session.links.values()) linkLost(link);
  old?.destroy();
  while (S === session) {
    try {
      const claim = await claimSlot(session);
      if (S !== session) { claim.peer.destroy(); return; }
      session.restarting = false;
      dropLink(claim.slot); // our new seat cannot also be someone else's
      usePeer(claim);
      return;
    } catch (err) {
      if (S !== session) return;
      console.warn('Rejoin failed:', err.type);
      renderBanner(err.type === 'room-full' ? describeJoinError(err) : undefined);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/* ============================================================
   Data links
   Both sides may dial at once. Each connection remembers who started
   it, and if two exist both sides keep the one started by the lower
   slot, so they always agree on which duplicate to close.
   ============================================================ */

function dial(slot) {
  if (!S.peer || S.peer.disconnected || S.peer.destroyed || S.dials.has(slot)) return;
  if (S.links.get(slot)?.status === 'connected') return;
  const conn = S.peer.connect(peerId(slot), { reliable: true, serialization: 'json', metadata: { sid: S.sid } });
  if (!conn) return;
  const timer = setTimeout(() => dialFailed(slot, conn), CONFIG.dialTimeoutMs);
  S.dials.set(slot, { conn, timer });
  setupConnection(conn, slot, S.slot);
}

function endDial(slot, keepOpen = false) {
  const d = S.dials.get(slot);
  if (!d) return;
  clearTimeout(d.timer);
  S.dials.delete(slot);
  if (!keepOpen) d.conn.close();
}

function dialFailed(slot, conn) {
  if (S?.dials.get(slot)?.conn !== conn) return;
  endDial(slot);
  const want = S.wanted.get(slot);
  if (!want || S.links.has(slot)) return;
  if (want.tries === 1) {
    toast('Someone is in the room, but a direct connection to them could not be made. Retrying. A TURN server (Settings) helps on restricted networks.', 9000);
  }
}

function onIncomingData(conn) {
  const slot = slotOf(conn.peer);
  if (slot < 0 || !isId(conn.metadata?.sid)) { conn.on('open', () => conn.close()); return; }
  setupConnection(conn, slot, slot);
  setTimeout(() => { // never introduced itself
    if (S?.links.get(slot)?.conn !== conn) conn.close();
  }, CONFIG.dialTimeoutMs);
}

function setupConnection(conn, slot, startedBy) {
  const session = S;
  conn.startedBy = startedBy;
  conn.on('open', () => {
    if (S !== session) return conn.close();
    conn.send({ t: 'hello', sid: S.sid, name: S.name, media: mediaState() });
  });
  conn.on('data', (raw) => {
    if (S !== session) return;
    const msg = parseMessage(raw);
    if (!msg) return console.warn('Ignored an invalid message from', conn.peer);
    const link = S.links.get(slot);
    if (msg.t === 'hello' && link?.conn !== conn) adopt(conn, slot, msg);
    else if (link?.conn === conn) handleMessage(link, msg);
  });
  const closed = () => {
    if (S !== session) return;
    dialFailed(slot, conn);
    const link = S.links.get(slot);
    if (link?.conn === conn) linkLost(link);
  };
  conn.on('close', closed);
  conn.on('error', (err) => {
    console.warn('Data connection error:', err.type || err.message);
    if (!conn.open) closed();
  });
}

function adopt(conn, slot, hello) {
  if (S.dials.get(slot)?.conn === conn) endDial(slot, true);
  if (hello.sid === S.sid) return conn.close();

  // The same person may come back on a different seat after losing theirs.
  let known = false;
  for (const other of [...S.links.values()]) {
    if (other.sid === hello.sid && other.slot !== slot) { dropLink(other.slot); known = true; }
  }

  let link = S.links.get(slot);
  if (link && link.sid !== hello.sid) { // a new visitor took this seat
    dropLink(slot, `${link.name} left.`);
    link = null;
  }
  if (link?.status === 'connected') {
    const duplicate = link.conn.startedBy !== conn.startedBy;
    if (duplicate && link.conn.startedBy < conn.startedBy) return conn.close();
  }

  const isNew = !link;
  if (isNew) {
    link = { slot, sid: hello.sid, call: null, stream: null, rtt: 0, pingTs: 0, cardsSentAt: 0, tile: makeTile() };
    S.links.set(slot, link);
  }
  const oldConn = link.conn;
  Object.assign(link, {
    conn, name: hello.name, media: hello.media, status: 'connected',
    lastSeen: Date.now(), callTries: 0, callAt: 0, mediaFailed: false,
  });
  if (oldConn && oldConn !== conn) oldConn.close();
  S.wanted.delete(slot);
  if (isNew && !known) note(`${link.name} joined.`);

  sendTimer(link);
  send(link, { t: 'mode', mode: S.mode.mode, ver: S.mode.ver });
  sendCards(link);

  const early = S.earlyCalls.get(slot);
  if (early) { S.earlyCalls.delete(slot); onIncomingCall(early); }
  if (!link.call) requestMedia(link);
  renderPeople();
}

function send(link, msg) {
  if (link.status === 'connected' && link.conn.open) link.conn.send(msg);
}
function broadcast(msg) {
  for (const link of S.links.values()) send(link, msg);
}

function linkLost(link) {
  if (link.status !== 'connected') return;
  link.status = 'reconnecting';
  link.lostAt = Date.now();
  const conn = link.conn;
  link.conn = null;
  conn.close();
  closeCall(link);
  S.wanted.set(link.slot, { tries: 0, at: Date.now() });
  renderPeople();
}

function dropLink(slot, message) {
  const link = S.links.get(slot);
  if (!link) return;
  S.links.delete(slot);
  S.wanted.delete(slot);
  const conn = link.conn;
  link.conn = null;
  conn?.close();
  closeCall(link);
  link.tile.remove();
  if (message) note(message);
  renderPeople();
}

function handleMessage(link, msg) {
  link.lastSeen = Date.now();
  switch (msg.t) {
    case 'media': link.media = msg.media; renderPeople(); break;
    case 'chat': addChat(link.name, msg.text, false); break;
    case 'timer': receiveTimer(link, msg); break;
    case 'mode': receiveMode(msg); break;
    case 'card': receiveCard(msg.card); break;
    case 'ping': receivePing(link, msg); break;
    case 'pong': if (msg.ts === link.pingTs) link.rtt = Math.min(5000, Math.max(0, performance.now() - msg.ts)); break;
    case 'callme': if (S.slot < link.slot) requestMedia(link); break;
    case 'bye': dropLink(link.slot, `${link.name} left.`); break;
  }
}

/* Pings detect dead links and also carry version numbers. If someone holds
   an older version, we send them ours. Nothing is ever re-broadcast on
   receipt, so updates cannot loop. */
function sendPings() {
  if (!S) return;
  advanceTimer();
  const peers = [...S.links.values()].filter((l) => l.status === 'connected').map((l) => l.slot);
  for (const link of S.links.values()) {
    link.pingTs = performance.now();
    send(link, { t: 'ping', ts: link.pingTs, peers, timer: S.timer.ver, mode: S.mode.ver, cards: cardDigest() });
  }
}

function receivePing(link, msg) {
  send(link, { t: 'pong', ts: msg.ts });
  advanceTimer();
  // Only user changes matter here; everyone computes phase changes locally.
  if (newer([...S.timer.ver.slice(0, 2), 0], [...msg.timer.slice(0, 2), 0])) sendTimer(link);
  if (newer(S.mode.ver, msg.mode)) send(link, { t: 'mode', mode: S.mode.mode, ver: S.mode.ver });
  if (msg.cards !== cardDigest() && Date.now() - link.cardsSentAt > 20000) sendCards(link);
  // They can see someone we cannot: connect to complete the mesh.
  for (const slot of msg.peers) {
    if (slot !== S.slot && !S.links.has(slot) && !S.wanted.has(slot)) S.wanted.set(slot, { tries: 0, at: 0 });
  }
}

/* Runs every second: timeouts, retries and signalling recovery. */
function tick() {
  if (!S) return;
  const now = Date.now();
  const wasAsleep = now - S.lastTick > 8000;
  S.lastTick = now;

  for (const link of [...S.links.values()]) {
    if (link.status === 'connected') {
      // After the tab was frozen, give queued messages a chance to arrive.
      if (wasAsleep) link.lastSeen = now - CONFIG.peerTimeoutMs + 6000;
      if (now - link.lastSeen > CONFIG.peerTimeoutMs) linkLost(link);
      else checkMedia(link, now);
    } else if (wasAsleep) {
      link.lostAt = now;
    } else if (now - link.lostAt > CONFIG.giveUpMs) {
      dropLink(link.slot, `${link.name} lost their connection.`);
    }
  }

  for (const [slot, want] of S.wanted) {
    if (S.dials.has(slot) || S.links.get(slot)?.status === 'connected') continue;
    const wait = want.tries >= CONFIG.maxTries ? 60000 : 3000;
    if (now - want.at < wait) continue;
    want.at = now;
    want.tries++;
    dial(slot);
  }

  const peer = S.peer;
  if (peer && now - (S.signalTryAt || 0) > 5000) {
    if (peer.destroyed) { S.signalTryAt = now; restartPeer(); }
    else if (peer.disconnected) {
      S.signalTryAt = now;
      try { peer.reconnect(); } catch (err) { console.warn('Signalling reconnect failed:', err.message); }
    }
  }
}

/* ============================================================
   Media calls
   One call per pair, always placed by the lower slot. Every call
   carries one audio and one video track for its whole life; turning
   sources on and off swaps tracks, so no renegotiation is needed.
   ============================================================ */

function makeBlankTracks() {
  audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
  audioCtx.resume().catch(() => {});
  if (blank) return;
  const canvas = el('canvas');
  canvas.width = 320; canvas.height = 180;
  canvas.getContext('2d').fillRect(0, 0, 320, 180);
  blank = {
    audio: audioCtx.createMediaStreamDestination().stream.getAudioTracks()[0],
    video: canvas.captureStream(1).getVideoTracks()[0],
  };
}
function dropBlankTracks() {
  blank?.audio.stop();
  blank?.video.stop();
  blank = null;
}

const outgoing = (kind) => (kind === 'audio' ? media.mic : media.screen || media.cam) || blank[kind];
const outgoingStream = () => new MediaStream([outgoing('audio'), outgoing('video')]);
const mediaState = () => ({ mic: media.micOn, cam: !!media.cam, screen: !!media.screen });

function requestMedia(link) {
  link.callAt = Date.now();
  link.callTries++;
  if (S.slot > link.slot) { // the other side places calls; ask again if it went missing
    if (link.callTries > 1) send(link, { t: 'callme' });
    return;
  }
  if (!S.peer || S.peer.disconnected) return;
  const call = S.peer.call(peerId(link.slot), outgoingStream(), { metadata: { sid: S.sid } });
  if (call) attachCall(link, call);
}

function onIncomingCall(call) {
  const slot = slotOf(call.peer);
  if (slot < 0 || slot > S.slot) return call.close();
  const link = S.links.get(slot);
  if (link?.status !== 'connected' || link.sid !== call.metadata?.sid) {
    // The call can overtake the data link. Keep it until that opens.
    S.earlyCalls.get(slot)?.close();
    S.earlyCalls.set(slot, call);
    setTimeout(() => {
      if (S?.earlyCalls.get(slot) === call) { S.earlyCalls.delete(slot); call.close(); }
    }, CONFIG.dialTimeoutMs);
    return;
  }
  link.callAt = Date.now();
  call.answer(outgoingStream());
  attachCall(link, call);
}

function attachCall(link, call) {
  closeCall(link);
  link.call = call;
  call.on('stream', (stream) => {
    if (link.call !== call) return;
    link.stream = stream;
    showStream(link.tile, stream);
    renderPeople();
  });
  const ended = () => { if (link.call === call) { closeCall(link); renderPeople(); } };
  call.on('close', ended);
  call.on('error', (err) => { console.warn('Media connection error:', err.type || err.message); ended(); });
}

function closeCall(link) {
  const call = link.call;
  link.call = null;
  link.stream = null;
  link.tile.querySelector('video').srcObject = null;
  call?.close();
}

function checkMedia(link, now) {
  const state = link.call?.peerConnection?.iceConnectionState;
  if (state === 'connected' || state === 'completed') {
    link.callTries = 0;
    link.callAt = now;
    if (link.mediaFailed) { link.mediaFailed = false; renderPeople(); }
    return;
  }
  if (now - link.callAt < CONFIG.mediaTimeoutMs) return;
  if (link.callTries < CONFIG.maxTries) return requestMedia(link);
  if (!link.mediaFailed) {
    link.mediaFailed = true;
    toast(`Audio and video with ${link.name} could not connect. Chat and the timer still work. Adding a TURN server in Settings may help.`, 9000);
    renderPeople();
  }
}

function mediaChanged() {
  if (S) {
    for (const link of S.links.values()) {
      for (const sender of link.call?.peerConnection?.getSenders() || []) {
        if (sender.track) sender.replaceTrack(outgoing(sender.track.kind)).catch((err) => console.warn('Track swap failed:', err));
      }
    }
    broadcast({ t: 'media', media: mediaState() });
    const preview = media.screen || media.cam;
    showStream(S.tile, preview ? new MediaStream([preview]) : null);
  }
  renderControls();
  if (S) renderPeople();
}

function describeMediaError(err, device) {
  switch (err.name) {
    case 'NotAllowedError': case 'SecurityError':
      return `Access to your ${device} is blocked. Allow it from the icon in the address bar, then try again.`;
    case 'NotFoundError': case 'OverconstrainedError': return `No ${device} was found.`;
    case 'NotReadableError': case 'AbortError': return `Your ${device} could not be started. Another app may be using it.`;
    default: return `Could not start your ${device}: ${err.message}`;
  }
}

/* Runs a permission request with its button disabled, and discards the
   result if the user left the room while the prompt was open. */
async function acquire(button, device, request) {
  const session = S;
  button.disabled = true;
  try {
    const stream = await request();
    if (S !== session) { stream.getTracks().forEach((t) => t.stop()); return null; }
    return stream.getTracks()[0];
  } catch (err) {
    if (S === session) toast(describeMediaError(err, device), 8000);
    return null;
  } finally {
    button.disabled = false;
    renderControls();
  }
}

const userMedia = (constraints) => {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('this page must be opened over HTTPS or on localhost.');
  return navigator.mediaDevices.getUserMedia(constraints);
};

async function setMic(on) {
  if (on && S.mode.mode === 'focus') return;
  if (on && !media.mic) {
    const track = await acquire($('micBtn'), 'microphone', async () => userMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }));
    if (!track) return;
    if (S.mode.mode === 'focus') { track.stop(); return; } // mode changed during the prompt
    track.onended = () => { releaseMic(); mediaChanged(); toast('Your microphone was disconnected.'); };
    media.mic = track;
  }
  media.micOn = on;
  if (media.mic) media.mic.enabled = on;
  mediaChanged();
}
function releaseMic() {
  media.mic?.stop();
  media.mic = null;
  media.micOn = false;
}

async function setCam(on) {
  if (on) {
    const track = await acquire($('camBtn'), 'camera', async () => userMedia({
      video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 }, facingMode: 'user' },
    }));
    if (!track) return;
    track.onended = () => { media.cam = null; mediaChanged(); toast('Your camera was disconnected.'); };
    media.cam = track;
  } else {
    media.cam?.stop(); // stop, not mute, so the camera light goes off
    media.cam = null;
  }
  mediaChanged();
}

async function setScreen(on) {
  if (on) {
    const session = S;
    $('screenBtn').disabled = true;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
      const track = stream.getVideoTracks()[0];
      if (S !== session) { track.stop(); return; }
      track.contentHint = 'detail';
      track.onended = () => { media.screen = null; mediaChanged(); };
      media.screen = track;
    } catch (err) {
      // Closing the picker is reported as NotAllowedError; that is a choice, not a fault.
      if (S === session && err.name !== 'NotAllowedError') toast(`Could not share your screen: ${err.message}`);
      return;
    } finally {
      $('screenBtn').disabled = false;
      renderControls();
    }
  } else {
    media.screen?.stop();
    media.screen = null;
  }
  mediaChanged();
}

function releaseMedia() {
  releaseMic();
  media.cam?.stop();
  media.screen?.stop();
  media.cam = media.screen = null;
  dropBlankTracks();
}

/* ============================================================
   Leaving
   ============================================================ */

function leave() {
  if (!S) return;
  const session = S;
  broadcast({ t: 'bye' });
  clearInterval(session.ticker);
  clearInterval(session.pinger);
  for (const d of session.dials.values()) clearTimeout(d.timer);
  for (const link of session.links.values()) closeCall(link);
  S = null;
  releaseMedia();
  setTimeout(() => session.peer?.destroy(), 300); // let "bye" go out first
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  $('grid').replaceChildren();
  $('chatLog').replaceChildren();
  $('room').hidden = $('modeSwitch').hidden = $('copyInvite').hidden = true;
  $('lobby').hidden = false;
  document.title = 'Study Session';
  sessionStorage.removeItem('study:shared');
  renderControls();
  renderBanner();
  renderLobby();
}

/* ============================================================
   Shared state: timer and mode
   Each holds a version [revision, author, step]. A user action raises
   the revision; the highest version is authoritative everywhere.
   Automatic phase changes only raise the step, so a client that was
   asleep can never override something a person actually did.
   ============================================================ */

function newer(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] > b[2];
}

function restoreShared(created) {
  // Someone opening an invite starts at revision 0, so the room's state wins.
  // A room creator starts at revision 1 with their preferred durations.
  const prefs = store.get('durations', {});
  const focus = created && isInt(prefs.focus, 1, 180) ? prefs.focus : 25;
  const brk = created && isInt(prefs.brk, 1, 60) ? prefs.brk : 5;
  const ver = created ? [1, S.sid, 0] : [0, '', 0];
  S.timer = { phase: 'focus', running: false, focus, brk, remaining: focus * 60000, endsAt: 0, done: 0, ver };
  S.mode = { mode: 'collab', ver };

  // After a reload, continue where this tab was.
  const saved = store.get('shared', null, 'sessionStorage');
  if (saved?.room === S.room) {
    const timer = validators.timer(saved.timer || {}), mode = validators.mode(saved.mode || {});
    if (timer && Number.isFinite(saved.endsAt)) S.timer = { ...timer, endsAt: saved.endsAt };
    if (mode) S.mode = mode;
  }
}

function saveShared() {
  store.set('shared', { room: S.room, timer: S.timer, endsAt: S.timer.endsAt, mode: S.mode }, 'sessionStorage');
}

const phaseMs = (t) => (t.phase === 'focus' ? t.focus : t.brk) * 60000;
const remainingMs = (t) => (t.running ? Math.max(0, t.endsAt - Date.now()) : t.remaining);

function nextPhase(t) { t.phase = t.phase === 'focus' ? 'break' : 'focus'; }

/* Move past any finished phases. Every client computes the same result from
   the same end time, so no message is needed when a phase ends. */
function advanceTimer() {
  const t = S.timer;
  let changed = false;
  while (t.running && t.endsAt <= Date.now()) {
    if (t.phase === 'focus') t.done++;
    nextPhase(t);
    t.endsAt += phaseMs(t);
    t.ver = [t.ver[0], t.ver[1], t.ver[2] + 1];
    changed = true;
  }
  if (changed) {
    saveShared();
    chime();
    toast(t.phase === 'break' ? 'Focus finished. Time for a break.' : 'Break is over. Back to focus.');
  }
}

/* The time left is sent rather than a clock time, because devices' clocks
   disagree. The receiver turns it into its own end timestamp. */
function timerMessage() {
  const { phase, running, focus, brk, done, ver } = S.timer;
  return { t: 'timer', phase, running, focus, brk, done, ver, remaining: Math.round(remainingMs(S.timer)) };
}
function sendTimer(link) { advanceTimer(); send(link, timerMessage()); }

function changeTimer(change) {
  if (!S) return;
  advanceTimer();
  const t = S.timer;
  t.remaining = remainingMs(t);
  change(t);
  t.remaining = Math.round(t.remaining);
  t.endsAt = t.running ? Date.now() + t.remaining : 0;
  t.ver = [t.ver[0] + 1, S.sid, 0];
  saveShared();
  broadcast(timerMessage());
  renderTimer();
}

function receiveTimer(link, msg) {
  advanceTimer();
  if (!newer(msg.ver, S.timer.ver)) return;
  const { t: _type, ...timer } = msg;
  S.timer = { ...timer, endsAt: timer.running ? Date.now() + timer.remaining - link.rtt / 2 : 0 };
  saveShared();
  renderTimer();
}

function setMode(mode) {
  if (!S || S.mode.mode === mode) return;
  S.mode = { mode, ver: [S.mode.ver[0] + 1, S.sid, 0] };
  broadcast({ t: 'mode', mode, ver: S.mode.ver });
  applyMode('You');
}
function receiveMode(msg) {
  if (!newer(msg.ver, S.mode.ver)) return;
  const changed = msg.mode !== S.mode.mode;
  S.mode = { mode: msg.mode, ver: msg.ver };
  applyMode(changed ? nameOf(msg.ver[1]) : null);
}
function applyMode(who) {
  saveShared();
  const focus = S.mode.mode === 'focus';
  if (focus && media.mic) { releaseMic(); mediaChanged(); }
  if (who) {
    note(focus ? `${who} switched to Focus. Microphones are off.` : `${who} switched to Collaborate. You can unmute to talk.`);
  }
  renderMode();
}

function nameOf(sid) {
  if (sid === S.sid) return 'You';
  for (const link of S.links.values()) if (link.sid === sid) return link.name;
  return 'Someone';
}

function chime() {
  if (!store.get('sound', true) || !audioCtx) return;
  audioCtx.resume().catch(() => {});
  [660, 880].forEach((freq, i) => {
    const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
    const at = audioCtx.currentTime + i * 0.25;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.2, at + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.6);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(at);
    osc.stop(at + 0.65);
  });
}

/* ============================================================
   Chat
   ============================================================ */

let unread = 0;

function appendChat(node) {
  const log = $('chatLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(node);
  while (log.children.length > 300) log.firstChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}
const note = (text) => appendChat(el('li', 'note', text));

function addChat(name, text, mine) {
  const li = el('li', mine ? 'me' : '');
  const who = el('span', 'who', mine ? 'You' : name);
  who.append(el('time', '', new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  li.append(who, text);
  appendChat(li);
  if (mine) { $('chatLog').scrollTop = $('chatLog').scrollHeight; return; }
  if ($('pane-chat').hidden) {
    unread++;
    renderBadge();
    // Focus mode keeps the badge but does not interrupt.
    if (S.mode.mode === 'collab') toast(`${name}: ${text.slice(0, 120)}`, 4000);
  }
}
function renderBadge() {
  $('chatBadge').hidden = unread === 0;
  $('chatBadge').textContent = unread > 99 ? '99+' : unread;
}

/* ============================================================
   Personal checklist (never leaves this browser)
   ============================================================ */

let tasks = store.get('tasks', []);
if (!Array.isArray(tasks)) tasks = [];
tasks = tasks.filter((t) => t && isText(t.text, 200)).map((t) => ({ text: t.text, done: t.done === true }));

function saveTasks() { store.set('tasks', tasks); renderTasks(); }

function renderTasks() {
  $('taskList').replaceChildren(...tasks.map((task) => {
    const li = el('li'), label = el('label', ''), box = el('input');
    box.type = 'checkbox';
    box.checked = task.done;
    box.onchange = () => { task.done = box.checked; saveTasks(); };
    label.append(box, el('span', task.done ? 'done' : '', task.text));
    const remove = el('button', 'linklike small', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${task.text}`);
    remove.onclick = () => { tasks = tasks.filter((t) => t !== task); saveTasks(); };
    li.append(label, remove);
    return li;
  }));
  $('clearDone').hidden = !tasks.some((t) => t.done);
}

/* ============================================================
   Shared flashcards
   Each card has its own revision and the newest wins. Deleted cards
   leave a marker so an absent friend cannot bring them back.
   Kept in localStorage for the five most recent rooms.
   ============================================================ */

const deck = { currentId: null, flipped: false, editing: null };

function loadCards(room) {
  const saved = store.get('cards', []);
  const entry = Array.isArray(saved) ? saved.find((r) => r?.room === room) : null;
  const cards = new Map();
  for (const raw of Array.isArray(entry?.cards) ? entry.cards : []) {
    const card = cleanCard(raw);
    if (card) cards.set(card.id, card);
  }
  return cards;
}
function saveCards() {
  let saved = store.get('cards', []);
  if (!Array.isArray(saved)) saved = [];
  const mine = { room: S.room, cards: [...S.cards.values()] };
  store.set('cards', [mine, ...saved.filter((r) => r && r.room !== S.room)].slice(0, 5));
}

const visibleCards = () => [...S.cards.values()].filter((c) => !c.del).sort((a, b) => (a.id < b.id ? -1 : 1));
const cardVersion = (c) => [c.rev, c.by, 0];

function cardDigest() {
  const text = [...S.cards.values()].map((c) => `${c.id}:${c.rev}:${c.by}`).sort().join();
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = (hash * 33 ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

function sendCards(link) {
  link.cardsSentAt = Date.now();
  for (const card of S.cards.values()) send(link, { t: 'card', card });
}

function putCard(card) { // a local change
  S.cards.set(card.id, card);
  saveCards();
  broadcast({ t: 'card', card });
  renderDeck();
}
function receiveCard(card) {
  const have = S.cards.get(card.id);
  if (have ? !newer(cardVersion(card), cardVersion(have)) : S.cards.size >= CONFIG.maxCards * 3) return;
  S.cards.set(card.id, card);
  saveCards();
  renderDeck();
}

function renderDeck() {
  const cards = visibleCards();
  $('deck').hidden = cards.length === 0;
  $('deckEmpty').hidden = cards.length > 0;
  let index = cards.findIndex((c) => c.id === deck.currentId);
  if (index < 0 && cards.length) {
    index = Math.min(deck.index || 0, cards.length - 1);
    deck.currentId = cards[index].id;
    deck.flipped = false;
  }
  deck.index = Math.max(0, index);
  if (deck.editing && !cards.some((c) => c.id === deck.editing)) editCard(null);
  if (!cards.length) return;
  const card = cards[index];
  $('card').classList.toggle('flipped', deck.flipped);
  $('cardSide').textContent = deck.flipped ? 'Answer' : 'Question (select to flip)';
  $('cardText').textContent = deck.flipped ? card.a : card.q;
  $('cardPos').textContent = `${index + 1} of ${cards.length}`;
  $('cardPrev').disabled = $('cardNext').disabled = cards.length < 2;
}

function moveCard(delta) {
  const cards = visibleCards();
  if (!cards.length) return;
  deck.currentId = cards[(deck.index + delta + cards.length) % cards.length].id;
  deck.flipped = false;
  renderDeck();
}

function editCard(card) {
  deck.editing = card?.id || null;
  $('cardQ').value = card?.q || '';
  $('cardA').value = card?.a || '';
  $('cardFormTitle').textContent = card ? 'Edit card' : 'New card';
  $('cardSave').textContent = card ? 'Save changes' : 'Add card';
  $('cardCancel').hidden = !card;
  if (card) $('cardQ').focus();
}

/* ============================================================
   Rendering
   ============================================================ */

function lobbyError(text) {
  $('lobbyError').textContent = text;
  $('lobbyError').hidden = !text;
}

function roomFrom(text) {
  const match = /(?:^|#room=)([a-z0-9]{12})$/.exec(text.trim().toLowerCase());
  return match ? match[1] : null;
}

function renderLobby() {
  if (joining) return;
  const invited = roomFrom(location.hash);
  $('lobbyTitle').textContent = invited ? 'Join the study room' : 'Study with your friends';
  $('lobbyText').textContent = invited
    ? 'Pick a nickname your friends will recognise.'
    : 'Create a private room for up to four people and send them the link.';
  $('mainAction').textContent = invited ? 'Join room' : 'Create room';
  $('mainAction').disabled = $('joinCodeBtn').disabled = false;
  $('joinByCode').hidden = !!invited;
  $('newRoomInstead').hidden = !invited;
}

function showRoom() {
  $('lobby').hidden = true;
  $('room').hidden = $('modeSwitch').hidden = $('copyInvite').hidden = false;
  unread = 0;
  renderBadge();
  S.tile = makeTile(true);
  editCard(null);
  renderMode();
  renderTimer();
  renderDeck();
  renderControls();
}

function renderBanner(message) {
  let text = '';
  if (S) {
    if (message) text = message;
    else if (!navigator.onLine) text = 'You are offline. Reconnecting when your network is back.';
    else if (S.signalDown) text = 'Lost contact with the connection server. Current calls continue, but nobody new can join until it reconnects.';
  }
  $('banner').textContent = text;
  $('banner').hidden = !text;
}

function makeTile(self = false) {
  const tile = el('div', self ? 'tile self' : 'tile');
  const video = el('video');
  video.autoplay = video.playsInline = true;
  video.muted = self;
  const label = el('div', 'tile-label');
  label.append(el('span'));
  label.insertAdjacentHTML('beforeend', '<svg aria-hidden="true"><use href="#i-mic-off"/></svg>');
  const full = el('button', 'icon-btn');
  full.type = 'button';
  full.title = 'Full screen';
  full.setAttribute('aria-label', 'Full screen');
  full.innerHTML = '<svg><use href="#i-expand"/></svg>';
  full.hidden = !tile.requestFullscreen;
  full.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : tile.requestFullscreen()).catch(() => {});
  tile.append(video, el('div', 'avatar'), el('div', 'tile-note'), label, full);
  $('grid').append(tile);
  return tile;
}

function showStream(tile, stream) {
  const video = tile.querySelector('video');
  video.srcObject = stream;
  if (stream) video.play().catch((err) => {
    if (err.name !== 'NotAllowedError') return;
    toast('Click anywhere to hear and see your friends.');
    document.addEventListener('click', () => video.play().catch(() => {}), { once: true });
  });
}

function updateTile(tile, name, m, noteText, live) {
  tile.classList.toggle('has-video', live && (m.cam || m.screen));
  tile.classList.toggle('sharing', live && m.screen);
  tile.querySelector('.avatar').textContent = [...name][0].toUpperCase();
  tile.querySelector('.tile-label span').textContent = name + (m.screen ? ' (sharing screen)' : '');
  tile.querySelector('.tile-label svg').toggleAttribute('hidden', m.mic);
  tile.querySelector('.tile-note').replaceChildren(...(noteText ? [el('span', '', noteText)] : []));
}

function renderPeople() {
  const links = [...S.links.values()];
  const count = links.length + 1;
  $('grid').dataset.count = count;
  $('peopleCount').textContent = `In the room (${count} of ${CONFIG.maxPeople})`;
  $('peopleList').replaceChildren(
    el('li', '', `${S.name} (you)`),
    ...links.map((l) => el('li', l.status === 'connected' ? '' : 'lost', l.name + (l.status === 'connected' ? '' : ' (reconnecting)'))),
  );
  updateTile(S.tile, `${S.name} (you)`, mediaState(), '', true);
  for (const link of links) {
    const noteText = link.status !== 'connected' ? 'Reconnecting…'
      : link.mediaFailed ? 'No audio or video connection'
      : !link.stream ? 'Connecting audio and video…' : '';
    updateTile(link.tile, link.name, link.media, noteText, !!link.stream);
  }
}

function renderControls() {
  const locked = S?.mode.mode === 'focus';
  const set = (id, on, name) => { $(id).setAttribute('aria-pressed', on); if (name) icon($(id), name); };
  set('micBtn', media.micOn, media.micOn ? 'mic' : 'mic-off');
  set('camBtn', !!media.cam, media.cam ? 'cam' : 'cam-off');
  set('screenBtn', !!media.screen);
  $('micBtn').disabled = locked;
  $('micBtn').title = locked ? 'Microphones are off in Focus mode' : media.micOn ? 'Mute microphone' : 'Turn on microphone';
  $('camBtn').title = media.cam ? 'Turn off camera' : 'Turn on camera';
  $('screenBtn').querySelector('span').textContent = media.screen ? 'Stop sharing' : 'Share screen';
  if (!navigator.mediaDevices?.getDisplayMedia) {
    $('screenBtn').disabled = true;
    $('screenBtn').title = 'This browser cannot share a screen';
  }
}

function renderMode() {
  $('room').dataset.mode = S.mode.mode;
  for (const b of $('modeSwitch').children) b.setAttribute('aria-pressed', b.dataset.mode === S.mode.mode);
  renderControls();
}

function renderTimer() {
  if (!S) return;
  advanceTimer();
  const t = S.timer;
  const left = remainingMs(t);
  const seconds = Math.ceil(left / 1000);
  const clock = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const phase = t.phase === 'focus' ? 'Focus' : 'Break';
  const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
  setText('timerClock', clock);
  setText('timerPhase', phase);
  setText('timerInfo', `${t.focus} min focus, ${t.brk} min break. ${t.done} ${t.done === 1 ? 'session' : 'sessions'} done.`);
  setText('timerToggle', t.running ? 'Pause' : left < phaseMs(t) ? 'Resume' : 'Start');
  $('timer').dataset.phase = t.phase;
  $('timerBar').style.transform = `scaleX(${Math.min(1, Math.max(0, 1 - left / phaseMs(t)))})`;
  const title = t.running ? `${clock} ${phase} | Study Session` : 'Study Session';
  if (document.title !== title) document.title = title;
}

/* ============================================================
   UI events
   ============================================================ */

$('nickname').value = cleanName(store.get('nickname', ''));

$('lobbyForm').onsubmit = (e) => {
  e.preventDefault();
  const typed = $('roomInput').value.trim();
  const invited = roomFrom(location.hash);
  if (invited) join(invited, false);
  else if (typed) $('joinCodeBtn').click();
  else join(randomId(12), true);
};
$('joinCodeBtn').onclick = () => {
  const room = roomFrom($('roomInput').value);
  if (room) join(room, false);
  else lobbyError('That is not a valid invite. Paste the whole link or the 12-character room code.');
};
$('newRoomInstead').onclick = () => {
  history.replaceState(null, '', location.pathname + location.search);
  lobbyError('');
  renderLobby();
};
window.addEventListener('hashchange', () => {
  if (S && roomFrom(location.hash) !== S.room) location.reload(); // opened another invite in this tab
  else renderLobby();
});

$('copyInvite').onclick = async () => {
  const link = `${location.origin}${location.pathname}#room=${S.room}`;
  try { await navigator.clipboard.writeText(link); toast('Invite link copied.'); }
  catch { prompt('Copy this invite link:', link); }
};
$('themeBtn').onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  store.set('theme', root.dataset.theme);
};
$('modeSwitch').onclick = (e) => { if (e.target.dataset.mode) setMode(e.target.dataset.mode); };

$('micBtn').onclick = () => setMic(!media.micOn);
$('camBtn').onclick = () => setCam(!media.cam);
$('screenBtn').onclick = () => setScreen(!media.screen);
$('leaveBtn').onclick = leave;

$('timerToggle').onclick = () => changeTimer((t) => { t.running = !t.running; });
$('timerReset').onclick = () => changeTimer((t) => {
  t.running = false; t.phase = 'focus'; t.done = 0; t.remaining = phaseMs(t);
});
$('timerSkip').onclick = () => changeTimer((t) => { nextPhase(t); t.remaining = phaseMs(t); });
$('timerEdit').onclick = () => {
  $('focusMin').value = S.timer.focus;
  $('breakMin').value = S.timer.brk;
  $('durationDialog').showModal();
};
$('durationForm').onsubmit = () => { // the browser has already checked the limits
  const focus = Number($('focusMin').value), brk = Number($('breakMin').value);
  store.set('durations', { focus, brk });
  changeTimer((t) => {
    const untouched = !t.running && t.remaining === phaseMs(t);
    t.focus = focus;
    t.brk = brk;
    if (untouched) t.remaining = phaseMs(t);
  });
};

$('settingsBtn').onclick = () => {
  const turn = store.get('turn', {}) || {};
  $('soundOn').checked = store.get('sound', true);
  $('turnUrl').value = turn.url || '';
  $('turnUser').value = turn.user || '';
  $('turnPass').value = turn.pass || '';
  $('settingsError').hidden = true;
  $('settingsDialog').showModal();
};
$('settingsForm').onsubmit = (e) => {
  const url = $('turnUrl').value.trim();
  if (url && !/^turns?:[\w.-]+(:\d+)?(\?transport=(udp|tcp))?$/.test(url)) {
    e.preventDefault();
    $('settingsError').textContent = 'The URL should look like turn:turn.example.com:3478.';
    $('settingsError').hidden = false;
    return;
  }
  store.set('sound', $('soundOn').checked);
  store.set('turn', { url, user: $('turnUser').value.trim(), pass: $('turnPass').value });
};
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });

const tabs = [...document.querySelectorAll('[role=tab]')];
function openTab(tab) {
  for (const t of tabs) {
    t.setAttribute('aria-selected', t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = t !== tab;
  }
  if (tab.id === 'tab-chat') {
    unread = 0;
    renderBadge();
    $('chatLog').scrollTop = $('chatLog').scrollHeight;
  }
}
tabs.forEach((tab, i) => {
  tab.onclick = () => openTab(tab);
  tab.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  };
});

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  broadcast({ t: 'chat', text });
  addChat(S.name, text, true);
  if (![...S.links.values()].some((l) => l.status === 'connected')) note('Nobody else is connected, so only you can see that message.');
  $('chatInput').value = '';
};
$('taskForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('taskInput').value.trim();
  if (!text) return;
  tasks.push({ text, done: false });
  $('taskInput').value = '';
  saveTasks();
};
$('clearDone').onclick = () => { tasks = tasks.filter((t) => !t.done); saveTasks(); };

$('card').onclick = () => { deck.flipped = !deck.flipped; renderDeck(); };
$('cardPrev').onclick = () => moveCard(-1);
$('cardNext').onclick = () => moveCard(1);
$('cardEdit').onclick = () => editCard(S.cards.get(deck.currentId));
$('cardDelete').onclick = () => {
  const card = S.cards.get(deck.currentId);
  if (card && confirm('Delete this card for everyone?')) putCard({ id: card.id, rev: card.rev + 1, by: S.sid, del: true });
};
$('cardCancel').onclick = () => editCard(null);
$('cardForm').onsubmit = (e) => {
  e.preventDefault();
  const q = $('cardQ').value.trim(), a = $('cardA').value.trim();
  if (!q || !a) return toast('A card needs a question and an answer.');
  const old = S.cards.get(deck.editing);
  if (!old && visibleCards().length >= CONFIG.maxCards) return toast(`A room can hold ${CONFIG.maxCards} cards.`);
  // The time prefix keeps cards in the order they were made.
  const id = old?.id || Date.now().toString(36) + randomId(4);
  deck.currentId = id;
  deck.flipped = false;
  editCard(null);
  putCard({ id, q, a, rev: (old?.rev || 0) + 1, by: S.sid });
};

window.addEventListener('online', () => { if (S) { S.signalTryAt = 0; renderBanner(); } });
window.addEventListener('offline', () => renderBanner());
window.addEventListener('pagehide', () => {
  if (!S) return;
  broadcast({ t: 'bye' });
  S.peer?.destroy();
});
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

setInterval(renderTimer, 250);
renderTasks();
openTab(tabs[0]);
renderLobby();
if (location.hash && !roomFrom(location.hash)) lobbyError('This invite link is incomplete. Ask your friend to send it again.');
