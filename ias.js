// Painel das IAs: monta, a partir do que o PC leu (ias.js), o que a tela mostra.
// - Claude e Codex: uso de cada janela de limite e a hora em que volta;
// - modo reserva (OmniRoute): ligado para quem, qual IA da fila está respondendo agora,
//   a próxima da fila e quantas vezes cada uma foi usada ou recusou (limite) nas últimas 24 h.
(function (root) {
  const MIN = 60 * 1000;
  const WINDOW_NAMES = { fiveHour: '5 h', sevenDay: '7 dias', sevenDayOpus: '7 dias (Opus)', sevenDaySonnet: '7 dias (Sonnet)', primary: '5 h', secondary: 'semana', weekly: 'semana' };
  const TOOL_NAMES = { claude: 'Claude', codex: 'Codex' };
  const at = (s) => (s ? new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`).getTime() : 0);

  // Uma ferramenta paga (Claude ou Codex).
  function tool(key, info, reserve, now) {
    const r = reserve?.[key] || {};
    const windows = Object.entries(info?.windows || {})
      .filter(([, w]) => w && typeof w.percent === 'number')
      .map(([k, w]) => ({ key: k, name: WINDOW_NAMES[k] || k, percent: Math.round(w.percent), resetsAt: w.resetsAt && w.resetsAt > now ? w.resetsAt : null, full: w.percent >= 98 && !(w.resetsAt && w.resetsAt <= now) }));
    const status = info?.status || 'unknown';
    const until = r.until && r.until > now ? r.until : null;
    let note = '';
    if (r.on) note = until ? 'limite acabou: está na reserva até o limite voltar' : 'na reserva';
    else if (status === 'loggedOut') note = 'o Mini Office não consegue ler o uso (sem login)';
    else if (status !== 'ok') note = 'uso desconhecido';
    // A volta do limite: a hora anotada pela reserva ou a janela cheia que zera mais tarde.
    const back = until || Math.max(0, ...windows.filter((w) => w.full && w.resetsAt).map((w) => w.resetsAt)) || null;
    return { key, name: TOOL_NAMES[key] || key, status, plan: info?.plan || '', windows, reserve: !!r.on, back, note };
  }

  // A fila do OmniRoute: a mesma ordem para todos os combos do modo reserva (priority).
  function queue(omni, now) {
    if (!omni || omni.error || !omni.combos?.length) return null;
    const combo = omni.combos[0];
    const stats = new Map((omni.models || []).map((m) => [`${m.provider}/${m.model}`, m]));
    const statOf = (full) => stats.get(full) || stats.get(full.replace(/^([^/]+)\/\1\//, '$1/')) || null;
    const lastOk = (omni.recent || []).find((r) => r.ok && r.provider !== r.model && r.model);
    const current = lastOk ? `${lastOk.provider}/${lastOk.model}` : null;
    const items = combo.models.map((m, i) => {
      const s = statOf(m) || {};
      const limitedAt = at(s.lastLimitAt);
      const okAt = at(s.lastOkAt);
      return {
        n: i + 1,
        model: m,
        label: m.replace(/^[^/]+\//, '').replace(/^nvidia\//, ''),
        provider: m.split('/')[0],
        ok: s.ok || 0,
        limited: s.limited || 0,
        tokens: s.tokens || 0,
        lastOkAt: okAt || null,
        // Recusou por limite há menos de 10 min e não respondeu depois disso.
        cooling: !!limitedAt && now - limitedAt < 10 * MIN && limitedAt > okAt,
        current: !!current && (current === m || `${m.split('/')[0]}/${m}` === current || current.endsWith(`/${m.replace(/^[^/]+\//, '')}`)),
      };
    });
    const ci = items.findIndex((x) => x.current);
    const next = items.slice(ci + 1).find((x) => !x.cooling) || null;
    if (next) next.next = true;
    return { name: combo.name, strategy: combo.strategy, items, current: ci >= 0 ? items[ci] : null, next, lastAt: lastOk ? at(lastOk.at) : null, combos: omni.combos.map((c) => c.name) };
  }

  function build({ usage = {}, ias = {}, now = Date.now() } = {}) {
    const reserve = ias.reserve || {};
    const tools = ['claude', 'codex'].map((k) => tool(k, usage[`.${k}`], reserve, now));
    const q = queue(ias.omni, now);
    const anyReserve = tools.some((t) => t.reserve);
    return { tools, queue: q, anyReserve, installed: !!reserve.installed, log: reserve.log || [], omniError: ias.omni?.error || null };
  }

  const api = { build, tool, queue };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Ias = api;
})(typeof window !== 'undefined' ? window : globalThis);
