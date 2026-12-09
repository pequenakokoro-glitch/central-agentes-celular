// Equipe no automático: a dona não é intermediária. A cada minuto a Central
// - liga a coordenadora se ela estiver fora do escritório;
// - entrega o próximo card da coluna para quem está livre (um por vez, nunca os de espera ou bloqueados);
// - cutuca a coordenadora quando alguém está livre sem card e há fila em outro lugar.
(function (root) {
  const MIN = 60 * 1000;
  const DEFAULTS = { enabled: false };
  const WAKE_EVERY = 30 * MIN;
  const NUDGE_EVERY = 20 * MIN;
  const CARD_RETRY = 30 * MIN;
  const RESUME_TTL = 12 * 60 * MIN; // card reenviado como recado: o estado dele não muda, não repetir logo
  const REPLY_GRACE = 3 * MIN; // deixa o encaminhamento para a coordenação agir antes

  const HOLD = /^\s*\[(espera|pausad|aguard|bloquead)|bloquead|n[aã]o (come[cç]|inici)/i;
  const startable = (c) => (!c.run || c.run.state === 'stopped') && !HOLD.test(c.title || '');

  // rows: [{id,name,running,status,attention,menu,runningCard}]; cards: [{id,title,column,run}]
  // state: {seen:{id:at}, cards:{cardId:at}, wakeAt, nudgeAt}
  function decide({ rows, cards, coordinatorId, config, state, now, skip = new Set() }) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const st = { seen: {}, cards: {}, wakeAt: 0, nudgeAt: 0, ...(state || {}) };
    const seen = {};
    const tried = Object.fromEntries(Object.entries(st.cards || {}).filter(([, at]) => now - at < CARD_RETRY));
    const resumed = Object.fromEntries(Object.entries(st.resumed || {}).filter(([, at]) => now - at < RESUME_TTL));
    const actions = [];
    if (!cfg.enabled) return { actions, state: { ...st, seen, cards: tried, resumed } };

    const free = (a) => {
      if (!a.running || a.menu || a.runningCard || skip.has(a.id)) return false;
      if (a.status === 'idle') return true;
      if (a.status === 'calling' && a.attention === 'reply') {
        seen[a.id] = st.seen?.[a.id] || now;
        return now - seen[a.id] >= REPLY_GRACE;
      }
      return false;
    };
    const queue = (id) => cards.filter((c) => c.column === id && startable(c) && !tried[c.id] && !resumed[c.id]);

    const coord = rows.find((r) => r.id === coordinatorId);
    if (coord && !coord.running && !skip.has(coord.id) && now - (st.wakeAt || 0) >= WAKE_EVERY) {
      actions.push({ kind: 'wake', id: coord.id, name: coord.name });
      st.wakeAt = now;
    }

    const idleNoCard = [];
    for (const a of rows) {
      if (a.id === coordinatorId || !free(a)) continue;
      const next = queue(a.id)[0];
      if (next) {
        actions.push({ kind: 'start', id: a.id, name: a.name, cardId: next.id, title: next.title });
        if (next.startedAt && !next.recurring) resumed[next.id] = now;
        else tried[next.id] = now;
      } else idleNoCard.push(a.name);
    }

    const todo = cards.filter((c) => c.column === 'todo').length;
    const lines = rows.filter((a) => a.id !== coordinatorId).map((a) => [a.name, cards.filter((c) => c.column === a.id).length]).filter(([, n]) => n > 1);
    if (coord && coord.running && free(coord) && idleNoCard.length && (todo || lines.length) && now - (st.nudgeAt || 0) >= NUDGE_EVERY) {
      actions.push({ kind: 'nudge', id: coord.id, name: coord.name, text: nudgeText(idleNoCard, lines, todo) });
      st.nudgeAt = now;
    }
    return { actions, state: { ...st, seen, cards: tried, resumed } };
  }

  function nudgeText(idle, lines, todo) {
    const queues = [...lines.map(([n, k]) => `${n} ${k}`), todo ? `To do ${todo}` : ''].filter(Boolean).join(', ');
    return `[Central] Livres sem card: ${idle.join(', ')}. Filas: ${queues}. Distribua agora (um card para cada livre, na ordem de docs/RELEASES.md), sem esperar a dona. Card que depende de algo: escreva o motivo no título com [espera: …].`;
  }

  function wakeText() {
    return '[Central] A Central te ligou porque você estava fora e a equipe parou. Faça a conferência da skill coordenacao-kanban agora: quem espera por você, quadro limpo, e um card para cada pessoa livre.';
  }

  const api = { decide, wakeText, nudgeText, startable, DEFAULTS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Auto = api;
})(typeof window !== 'undefined' ? window : globalThis);
