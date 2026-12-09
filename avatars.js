// Imagens dos agentes: o desenho é do próprio Mini Office. Ele entrega o código do boneco para o
// celular dele por /api/ui; a Central pede do mesmo jeito, pela conexão ao vivo, e guarda neste
// aparelho. Nada desse código fica no repositório da Central nem na página pública.
(function (root) {
  const KEY = 'central-avatar-js';
  const cache = new Map();
  let ready = null;
  let listeners = [];

  function cached() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch {
      return null;
    }
  }

  function inject(js) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
      const s = document.createElement('script');
      s.src = url;
      s.onload = () => resolve(typeof HabblaudAvatar !== 'undefined');
      s.onerror = () => resolve(false);
      document.head.append(s);
    });
  }

  // api: (path, body) => Promise (Link.api). Chama de novo quando a conexão volta; carrega uma vez.
  function load(api) {
    if (typeof HabblaudAvatar !== 'undefined') return Promise.resolve(true);
    if (ready) return ready;
    ready = (async () => {
      const old = cached();
      const r = await api('/api/ui', { loader: 1, have: old?.hash || '' });
      let js = null;
      if (!r.error && r.files?.js?.[0]) {
        js = r.files.js[0];
        try {
          localStorage.setItem(KEY, JSON.stringify({ hash: r.hash, js }));
        } catch {}
      } else if (!r.error && old?.js && r.hash === old.hash) js = old.js;
      else if (old?.js) js = old.js; // sem conexão: usa o que já tinha
      const ok = js ? await inject(js) : false;
      if (!ok) ready = null; // tenta de novo depois
      if (ok) listeners.forEach((fn) => fn());
      return ok;
    })();
    return ready;
  }

  function url(appearance) {
    if (typeof HabblaudAvatar === 'undefined' || !appearance) return null;
    const key = JSON.stringify(appearance);
    if (cache.has(key)) return cache.get(key);
    try {
      const u = HabblaudAvatar.bustCanvas(HabblaudAvatar.normalizeAppearance(appearance), 3).toDataURL();
      cache.set(key, u);
      return u;
    } catch {
      return null;
    }
  }

  const api = { load, url, onReady: (fn) => listeners.push(fn), get loaded() { return typeof HabblaudAvatar !== 'undefined'; } };
  root.Avatars = api;
})(typeof window !== 'undefined' ? window : globalThis);
