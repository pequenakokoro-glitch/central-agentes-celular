// Conexão com o Mini Office pela mesma porta que o celular usa ("Acesso pelo celular").
// O Mini Office fica registrado no servidor público de signaling do PeerJS com um id (hostId).
// Aqui abrimos um id aleatório, mandamos uma OFFER para ele, e o resto vai por um data channel
// WebRTC cifrado. A autenticação é um HMAC do token sobre os nonces e os fingerprints DTLS dos
// dois lados: o token nunca vai pela rede. Nada no Mini Office muda: somos só mais um "celular".
'use strict';

const Link = (() => {
  const SIGNAL = 'wss://0.peerjs.com/peerjs?key=peerjs';
  const ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ];
  const CHANNEL = 'mini-office';
  const CHUNK = 12000;
  const ATTEMPT_MS = 20000;
  const REQUEST_MS = 30000;

  const rand = (n = 12) => {
    const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
    return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => chars[b % chars.length]).join('');
  };
  const fingerprint = (sdp) => {
    const m = String(sdp || '').match(/^a=fingerprint:(\S+) (\S+)/m);
    return m ? `${m[1].toLowerCase()} ${m[2].toUpperCase()}` : '';
  };
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  async function hmac(key, parts) {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(parts.join('|'))));
  }

  let pair = null; // { h: hostId, k: token }
  // Mesmo id no signaling enquanto a Central estiver aberta: o Mini Office só descarta as
  // conexões antigas de quem manda OFFER com o mesmo id (src). Com um id novo a cada
  // reconexão, as antigas ficavam ocupando vaga até lotar o limite dele (12) e ninguém mais entrava.
  let me = { id: `mop${rand(16)}`, token: rand(16) };
  let lostTimer = 0;
  let ws = null;
  let wsOpen = false;
  let heartbeat = 0;
  let pc = null;
  let channel = null;
  let cid = '';
  let remoteSet = false;
  let pending = [];
  let authed = false;
  let expectProof = null;
  let attemptTimer = 0;
  let retryTimer = 0;
  let seq = 0;
  let chunkSeq = 0;
  const parts = new Map();
  const requests = new Map();
  const listeners = { status: [], event: [] };
  let status = 'off'; // off | connecting | on | denied

  const emit = (type, ...args) => listeners[type].forEach((fn) => fn(...args));
  const setStatus = (s) => {
    if (status === s) return;
    status = s;
    emit('status', s);
  };

  function signal(type, payload) {
    if (wsOpen) ws.send(JSON.stringify({ type, payload, dst: pair.h }));
  }

  function openSocket() {
    if (ws || !pair) return;
    const socket = new WebSocket(`${SIGNAL}&id=${me.id}&token=${me.token}&version=1.5.4`);
    ws = socket;
    socket.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.type === 'OPEN') {
        wsOpen = true;
        call();
      } else if (m.type === 'ID-TAKEN') {
        me = { id: `mop${rand(16)}`, token: rand(16) }; // o servidor ainda guarda o id antigo
        socket.close();
      } else if (m.src === pair?.h) onSignal(m);
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      wsOpen = false;
      teardown();
      schedule(4000);
    };
    socket.onerror = () => socket.close();
    clearInterval(heartbeat);
    heartbeat = setInterval(() => wsOpen && socket.send('{"type":"HEARTBEAT"}'), 5000);
  }

  function teardown() {
    clearTimeout(attemptTimer);
    clearTimeout(lostTimer);
    try {
      channel?.close();
      pc?.close();
    } catch {}
    channel = null;
    pc = null;
    remoteSet = false;
    pending = [];
    expectProof = null;
    if (authed) authed = false;
    for (const r of requests.values()) {
      clearTimeout(r.timer);
      r.resolve({ error: 'offline' });
    }
    requests.clear();
    if (status !== 'denied' && pair) setStatus('connecting');
  }

  function schedule(ms) {
    clearTimeout(retryTimer);
    if (status === 'denied' || !pair) return;
    retryTimer = setTimeout(() => (wsOpen ? call() : openSocket()), ms);
  }

  function sendText(text) {
    if (!channel || channel.readyState !== 'open') return false;
    if (text.length <= CHUNK) {
      channel.send(text);
      return true;
    }
    const n = Math.ceil(text.length / CHUNK);
    const id = ++chunkSeq;
    for (let i = 0; i < n; i++) channel.send(JSON.stringify(['~', id, i, n, text.slice(i * CHUNK, (i + 1) * CHUNK)]));
    return true;
  }

  function receive(data) {
    data = String(data);
    if (!data.startsWith('["~"')) return onText(data);
    let p;
    try {
      p = JSON.parse(data);
    } catch {
      return;
    }
    const [, id, i, n, s] = p;
    if (!Number.isInteger(n) || n < 1 || n > 400 || !Number.isInteger(i) || i < 0 || i >= n) return;
    let entry = parts.get(id);
    if (!entry) {
      if (parts.size > 8) parts.clear();
      parts.set(id, (entry = { got: 0, list: new Array(n) }));
    }
    if (entry.list[i] === undefined) entry.got++;
    entry.list[i] = String(s);
    if (entry.got === n) {
      parts.delete(id);
      onText(entry.list.join(''));
    }
  }

  async function call() {
    if (!wsOpen || !pair) return;
    teardown();
    cid = `dc_${rand(10)}`;
    const myCid = cid;
    const peer = new RTCPeerConnection({ iceServers: ICE });
    pc = peer;
    const ch = peer.createDataChannel(CHANNEL);
    channel = ch;
    ch.onmessage = (e) => channel === ch && receive(e.data);
    ch.onclose = () => channel === ch && (teardown(), schedule(1500));
    peer.onicecandidate = (e) => e.candidate && pc === peer && signal('CANDIDATE', { candidate: e.candidate.toJSON(), type: 'data', connectionId: myCid });
    peer.onconnectionstatechange = () => {
      if (pc !== peer) return;
      clearTimeout(lostTimer);
      if (peer.connectionState === 'failed') return teardown(), schedule(2000);
      // "disconnected" pode durar muito sem virar "failed": se não voltar em 10 s, refaz a conexão.
      if (peer.connectionState === 'disconnected') lostTimer = setTimeout(() => pc === peer && (teardown(), schedule(500)), 10000);
    };
    attemptTimer = setTimeout(() => pc === peer && !authed && (teardown(), schedule(5000)), ATTEMPT_MS);
    try {
      await peer.setLocalDescription(await peer.createOffer());
      if (pc === peer) {
        signal('OFFER', { sdp: { sdp: peer.localDescription.sdp, type: 'offer' }, type: 'data', connectionId: myCid, label: myCid, reliable: true, serialization: 'raw' });
      }
    } catch {
      teardown();
      schedule(3000);
    }
  }

  async function onSignal(m) {
    const peer = pc;
    if (!peer || m.payload?.connectionId !== cid) return;
    if (m.type === 'ANSWER' && m.payload.sdp) {
      try {
        await peer.setRemoteDescription(m.payload.sdp);
        remoteSet = true;
        for (const c of pending.splice(0)) await peer.addIceCandidate(c).catch(() => {});
      } catch {
        teardown();
        schedule(3000);
      }
    } else if (m.type === 'CANDIDATE' && m.payload.candidate) {
      if (remoteSet) await peer.addIceCandidate(m.payload.candidate).catch(() => {});
      else pending.push(m.payload.candidate);
    }
  }

  async function onText(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.t === 'hi' && !authed && pc) {
      const nonce = rand(24);
      const p = [m.nonce, nonce, fingerprint(pc.localDescription?.sdp), fingerprint(pc.remoteDescription?.sdp)];
      const proof = await hmac(pair.k, ['phone', ...p]);
      expectProof = await hmac(pair.k, ['mac', ...p]);
      sendText(JSON.stringify({ t: 'auth', nonce, proof }));
    } else if (m.t === 'ok' && expectProof && !authed) {
      if (m.proof !== expectProof) return teardown(), schedule(5000);
      authed = true;
      clearTimeout(attemptTimer);
      setStatus('on');
    } else if (m.t === 'denied') {
      teardown();
      setStatus('denied');
    } else if (m.t === 'res' && authed) {
      const r = requests.get(m.id);
      if (!r) return;
      requests.delete(m.id);
      clearTimeout(r.timer);
      const data = m.data && typeof m.data === 'object' ? m.data : {};
      if (m.status >= 400 && !data.error) data.error = 'failed';
      r.resolve(data);
    } else if (m.t === 'event' && authed) emit('event', m.event, m.data);
  }

  // Pedido à API do Mini Office. Sempre devolve um objeto; falha vira { error }.
  function api(path, body) {
    if (!authed) return Promise.resolve({ error: 'offline' });
    const id = ++seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        requests.delete(id);
        resolve({ error: 'timeout' });
      }, REQUEST_MS);
      requests.set(id, { resolve, timer });
      if (!sendText(JSON.stringify({ t: 'req', id, method: body ? 'POST' : 'GET', path, body: body || null }))) {
        clearTimeout(timer);
        requests.delete(id);
        resolve({ error: 'offline' });
      }
    });
  }

  function start(next) {
    if (!next?.h || !next?.k) return setStatus('off');
    const same = pair && pair.h === next.h && pair.k === next.k;
    pair = next;
    if (same && status !== 'denied') return;
    if (status === 'denied') status = 'connecting';
    setStatus('connecting');
    if (wsOpen) call();
    else openSocket();
  }

  return {
    start,
    api,
    on: (type, fn) => listeners[type].push(fn),
    status: () => status,
    _test: { fingerprint, hmac, id: () => me.id },
  };
})();

if (typeof module !== 'undefined') module.exports = Link;
