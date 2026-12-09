// Equipe no automático: a dona não é intermediária. A cada minuto a Central
// - liga a coordenadora se ela estiver fora do escritório;
// - entrega o próximo card da coluna para quem está livre (um por vez, nunca os de espera ou bloqueados);
// - cutuca a coordenadora quando alguém está livre sem card e há fila em outro lugar.
(function (root) {
  const MIN = 60 * 1000;
  const DEFAULTS = { enabled: false };
  const WAKE_EVERY = 10 * MIN;
  const NUDGE_EVERY = 5 * MIN;
  const CARD_RETRY = 30 * MIN;
  const RESUME_TTL = 12 * 60 * MIN; // card reenviado como recado: o estado dele não muda, não repetir logo
  const REPLY_GRACE = 1 * MIN;
  const GIVE_GAP = 2 * MIN; // depois de entregar um card a alguém, dá 2 min para ele pegar antes de mandar outro
  const ASK_GRACE = 2 * MIN;
  const IDLE_LONG = 3 * MIN; // alguém livre sem card há tanto tempo: avisa mesmo com a coordenadora ocupada
  const QUEUED_STALE = 5 * MIN; // card "na fila" com o agente parado: a entrega se perdeu // deixa o encaminhamento para a coordenação agir antes

  const HOLD = /^\s*\[(espera|pausad|aguard|bloquead)|bloquead|n[aã]o (come[cç]|inici)/i;
  const startable = (c) => (!c.run || c.run.state === 'stopped') && !HOLD.test(c.title || '');

  // rows: [{id,name,running,status,attention,menu,runningCard}]; cards: [{id,title,column,run}]
  // state: {seen:{id:at}, cards:{cardId:at}, wakeAt, nudgeAt}
  function decide({ rows, cards, coordinatorId, config, state, now, skip = new Set(), attention = [] }) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const st = { seen: {}, cards: {}, wakeAt: 0, nudgeAt: 0, ...(state || {}) };
    const seen = {};
    const queued = {}; // agente parado com card "na fila": desde quando
    const idleSince = {}; // livre sem card: desde quando
    const stale = new Map(); // agente -> card na fila há muito tempo
    const tried = Object.fromEntries(Object.entries(st.cards || {}).filter(([, at]) => now - at < CARD_RETRY));
    const resumed = Object.fromEntries(Object.entries(st.resumed || {}).filter(([, at]) => now - at < RESUME_TTL));
    const gave = Object.fromEntries(Object.entries(st.gave || {}).filter(([, at]) => now - at < GIVE_GAP));
    const actions = [];
    if (!cfg.enabled) return { actions, state: { ...st, seen, queued, idleSince: {}, cards: tried, resumed } };

    const free = (a) => {
      if (!a.running || a.menu || skip.has(a.id) || gave[a.id]) return false;
      const idle = a.status === 'idle' || (a.status === 'calling' && a.attention === 'reply');
      if (a.runningCard) {
        if (!idle || a.runningCard.run?.state !== 'queued') return false;
        queued[a.id] = st.queued?.[a.id] || now;
        if (now - queued[a.id] < QUEUED_STALE) return false;
        stale.set(a.id, a.runningCard);
        return true;
      }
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
      const lost = stale.get(a.id);
      const next = lost && !resumed[lost.id] ? { ...lost, startedAt: lost.startedAt || 'queued' } : queue(a.id)[0];
      if (next) {
        actions.push({ kind: 'start', id: a.id, name: a.name, cardId: next.id, title: next.title });
        gave[a.id] = now;
        if (next.startedAt && !next.recurring) resumed[next.id] = now;
        else tried[next.id] = now;
      } else {
        idleNoCard.push(a.name);
        idleSince[a.id] = st.idleSince?.[a.id] || now;
      }
    }
    const longIdle = Object.values(idleSince).some((at) => now - at >= IDLE_LONG);

    const todo = cards.filter((c) => c.column === 'todo').length;
    const lines = rows.filter((a) => a.id !== coordinatorId).map((a) => [a.name, cards.filter((c) => c.column === a.id).length]).filter(([, n]) => n > 1);
    // Qualquer card terminado conta (mesmo um só e sem mais nada previsto): alguém tem de fazer commit, push e Done.
    const finished = cards.filter((c) => c.column !== 'done' && c.column !== 'me' && c.run?.state === 'review' && !HOLD.test(c.title || '')).length;
    const needs = (idleNoCard.length && (todo || lines.length)) || finished > 0 || attention.length > 0;
    // Coordenadora parada com uma pergunta para a dona há 5 min: a dona não é intermediária.
    let asking = false;
    if (coord && coord.running && !coord.menu && coord.status === 'calling' && coord.attention === 'question') {
      seen[coord.id] = st.seen?.[coord.id] || now;
      asking = now - seen[coord.id] >= ASK_GRACE;
    }
    // Ocupada (ex.: lendo recados) não é motivo para o Atenção agora ou quem está parado esperarem: avisa a cada 5 min.
    const busyButNeeded = coord && coord.status === 'working' && (attention.length > 0 || (longIdle && (todo || lines.length)));
    if (coord && coord.running && !coord.menu && (((free(coord) || asking) && (needs || asking)) || busyButNeeded) && now - (st.nudgeAt || 0) >= NUDGE_EVERY) {
      const text = nudgeText(idleNoCard, lines, todo, finished, attention);
      actions.push({ kind: 'nudge', id: coord.id, name: coord.name, text: asking ? text.replace('[Central]', '[Central] A dona não responde perguntas de processo: decida pelas suas instruções e pelo AGENTS.md e siga. Só aprovação de produção na Play ou gasto de dinheiro espera por ela.') : text });
      st.nudgeAt = now;
    }
    return { actions, state: { ...st, seen, queued, idleSince, cards: tried, resumed, gave } };
  }

  function nudgeText(idle, lines, todo, finished = 0, attention = []) {
    const queues = [...lines.map(([n, k]) => `${n} ${k}`), todo ? `To do ${todo}` : ''].filter(Boolean).join(', ');
    const parts = ['[Central]'];
    if (attention.length) parts.push(`Atenção agora tem ${attention.length} ${attention.length === 1 ? 'item' : 'itens'}: trate todos até zerar (cada um sai da lista quando resolvido; use attention_now para ver a lista atual).\n${attention.slice(0, 10).map((a, i) => `${i + 1}. ${a.text}${a.hint ? ` → ${a.hint}` : ''}`).join('\n')}${attention.length > 10 ? `\n… e mais ${attention.length - 10}.` : ''}\n`);
    if (idle.length) parts.push(`Livres sem card: ${idle.join(', ')}. Filas: ${queues}. Distribua agora: passar card é trabalho seu (um card para cada livre, na ordem de docs/RELEASES.md; quem é da mesma função pode pegar da fila do colega), sem esperar a dona.`);
    if (finished) parts.push(`${finished} ${finished === 1 ? 'card terminado' : 'cards terminados'} (revisar) nas colunas: confira, faça commit e push do que falta e mova para Done; o que já não vale, mova para Done com o motivo.`);
    parts.push('Card que depende de algo: escreva o motivo no título com [espera: …].');
    return parts.join(' ');
  }

  function wakeText() {
    return '[Central] A Central te ligou porque você estava fora e a equipe parou. Faça a conferência da skill coordenacao-kanban agora: quem espera por você, quadro limpo, e um card para cada pessoa livre.';
  }

  const api = { decide, wakeText, nudgeText, startable, DEFAULTS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Auto = api;
})(typeof window !== 'undefined' ? window : globalThis);
