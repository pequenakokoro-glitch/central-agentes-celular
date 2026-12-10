// Celular: a mesma tela da Central (app.js), falando com a Central do PC em vez do Mini Office.
// link.js faz o transporte (WebRTC + HMAC) até o PC; aqui a gente adapta:
// - window.central: dados, ajustes e avisos vêm do PC;
// - Link.api(path): vira um pedido "/api" para o PC, que repassa ao Mini Office.
// O par (id do PC + token) vem do QR code no "#" do link e fica guardado só neste aparelho.
'use strict';

(() => {
  window.CENTRAL_PHONE = true;
  const PAIR_KEY = 'central-pair';

  function readPair() {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.get('h') && hash.get('k')) {
      const pair = { h: hash.get('h'), k: hash.get('k') };
      localStorage.setItem(PAIR_KEY, JSON.stringify(pair));
      history.replaceState(null, '', location.pathname);
      return pair;
    }
    try {
      const saved = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null');
      return saved?.h && saved?.k ? saved : null;
    } catch {
      return null;
    }
  }

  const raw = { api: Link.api, status: Link.status, start: Link.start, on: Link.on };
  let hello = null;
  let changed = () => {};
  const statusListeners = [];

  // Status que a tela vê: "on" só com o PC conectado E o Mini Office ao vivo lá.
  const shown = () => (raw.status() !== 'on' ? (raw.status() === 'denied' ? 'denied' : 'connecting') : hello?.live ? 'on' : 'off');

  async function loadHello() {
    const r = await raw.api('/hello');
    if (!r.error) hello = r;
    return hello;
  }

  Link.start = () => {}; // quem conecta é o adaptador, com o par do QR
  Link.status = shown;
  Link.api = (path, body) => raw.api('/api', { path, body: body || null });
  Link.on = (type, fn) => (type === 'status' ? statusListeners.push(fn) : raw.on(type, fn));

  raw.on('status', async (s) => {
    if (s === 'on') {
      await loadHello();
      changed();
    }
    if (s === 'denied') {
      localStorage.removeItem(PAIR_KEY);
      showPairing('O código mudou no PC. Escaneie o QR code de novo.');
    }
    statusListeners.forEach((fn) => fn(shown()));
  });
  raw.on('event', async (event) => {
    if (event !== 'changed') return;
    const before = hello?.live;
    await loadHello();
    changed();
    if (before !== hello?.live) statusListeners.forEach((fn) => fn(shown()));
  });

  const empty = { dir: '', exists: true, readAt: new Date().toISOString(), me: { name: '' }, agentOrder: [], agents: [], offices: [], clock: {}, usage: {}, remote: null, remoteEnabled: true };

  window.central = {
    read: async () => (hello || (raw.status() === 'on' && (await loadHello())) || {}).files || empty,
    config: async () => (hello || {}).config || {},
    setConfig: async (patch) => {
      const r = await raw.api('/config', patch);
      if (r.error) throw new Error(r.error);
      if (hello) hello.config = r;
      return r;
    },
    // Com a Central do celular aberta: mostra pelo service worker (no Android, new Notification não
    // funciona). Se este celular já recebe Web Push do PC, o PC manda e aqui não repete.
    notify: async (title, body) => {
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
      try {
        if (Notification.permission !== 'granted' || !('serviceWorker' in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        if (await reg.pushManager?.getSubscription()) return true;
        await reg.showNotification(title, { body, badge: 'badge-96.png', tag: 'central' });
      } catch {}
      return true;
    },
    // Web Push: o PC manda o aviso mesmo com a Central do celular fechada.
    pushState: async () => {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return { state: 'unsupported' };
      if (Notification.permission === 'denied') return { state: 'denied' };
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return { state: 'off' };
      const r = await raw.api('/push', { op: 'has', endpoint: sub.endpoint });
      return { state: r.has ? 'on' : 'off', count: r.count };
    },
    pushEnable: async () => {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return { error: 'denied' };
      const k = await raw.api('/push', { op: 'key' });
      if (k.error) return k;
      const reg = await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(k.key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (k.key.length % 4)) % 4)), (c) => c.charCodeAt(0));
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey).join() !== key.join()) {
        await sub.unsubscribe();
        sub = null;
      }
      sub = sub || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      return raw.api('/push', { op: 'subscribe', subscription: sub.toJSON() });
    },
    pushDisable: async () => {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return { ok: true };
      await raw.api('/push', { op: 'unsubscribe', endpoint: sub.endpoint });
      await sub.unsubscribe();
      return { ok: true };
    },
    pushTest: () => raw.api('/push', { op: 'test' }),
    openExternal: async (url) => window.open(url, '_blank', 'noopener'),
    copy: async (text) => navigator.clipboard?.writeText(text),
    which: async () => null,
    deliveries: async (cwd, force) => raw.api('/deliveries', { cwd, force: !!force }),
    // Atualização da Central do PC, pedida daqui: o PC baixa, testa, reinstala e abre de novo.
    updateCheck: async () => raw.api('/update', { op: 'check' }),
    updateApply: async () => raw.api('/update', { op: 'apply' }),
    onChanged: (fn) => (changed = fn),
  };

  function showPairing(text) {
    let el = document.getElementById('pairing');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pairing';
      el.className = 'pairing';
      document.body.append(el);
    }
    el.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'card';
    const h = document.createElement('h2');
    h.textContent = 'Conectar ao PC';
    const p = document.createElement('p');
    p.textContent = text || 'No PC, abra a Central dos Agentes → Metas e alertas → Celular e escaneie o QR code com a câmera.';
    box.append(h, p);
    el.append(box);
  }

  const pair = readPair();
  if (!pair) showPairing();
  else raw.start(pair);

  // Aviso no celular quando alguém espera você (precisa da permissão, pedida no primeiro toque).
  document.addEventListener(
    'click',
    () => {
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    },
    { once: true },
  );
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  // Botão "Instalar" no topo enquanto a Central não está instalada (o Chrome nem sempre mostra o aviso sozinho,
  // por exemplo logo depois de desinstalar).
  const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let deferred = null;
  function installButton() {
    if (installed() || document.getElementById('install')) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'install';
    b.className = 'primary';
    b.textContent = '📲 Instalar';
    b.addEventListener('click', async () => {
      if (deferred) {
        deferred.prompt();
        const r = await deferred.userChoice.catch(() => null);
        if (r?.outcome === 'accepted') b.remove();
        deferred = null;
        return;
      }
      const ios = /iphone|ipad/i.test(navigator.userAgent);
      alert(ios ? 'No iPhone: toque em Compartilhar (quadrado com seta) → "Adicionar à Tela de Início".' : 'No Chrome: toque no menu ⋮ (canto de cima) → "Instalar app" ou "Adicionar à tela inicial" → Instalar. Se abriu em outro navegador, abra este link no Chrome.');
    });
    document.querySelector('.top-right')?.prepend(b);
  }
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installButton();
  });
  addEventListener('appinstalled', () => document.getElementById('install')?.remove());
  installButton();
})();
