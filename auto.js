// Equipe no automático: a dona não é intermediária. A cada minuto a Central
// - liga a coordenadora se ela estiver fora do escritório;
// - entrega o próximo card da coluna para quem está livre (um por vez, nunca os de espera ou bloqueados);
// - cutuca a coordenadora quando alguém está livre sem card e há fila em outro lugar.
(function (root) {
  const MIN = 60 * 1000;
  const DEFAULTS = { enabled: false };
  const WAKE_EVERY = 10 * MIN;
  const NUDGE_EVERY = 5 * MIN;
  const NUDGE_BUSY = 10 * MIN; // ocupada: o recado fica na fila dela; não empilhar
  const CARD_RETRY = 10 * MIN;
  const RESUME_TTL = 20 * MIN; // card reenviado como recado: o estado dele não muda; tenta de novo em 20 min
  const REPLY_GRACE = 1 * MIN;
  const GIVE_GAP = 2 * MIN; // depois de entregar um card a alguém, dá 2 min para ele pegar antes de mandar outro
  const ASK_GRACE = 2 * MIN;
  const IDLE_LONG = 3 * MIN; // alguém livre sem card há tanto tempo: avisa mesmo com a coordenadora ocupada
  const REPLY_ACK = 3 * MIN; // terminou, respondeu e não tem mais card: a Central dá ciente (Esc) e ele sai do Atenção agora
  const ACK_AGAIN = 10 * MIN;
  const POKE_AGAIN = 15 * MIN; // parou no meio do card: manda continuar, e de novo a cada 15 min se seguir parado
  const WAKE_AGENT = 10 * MIN; // agente fora com card: chama e entrega (um por vez)
  // Itens do Atenção agora que a própria Central resolve (sem gastar token); o resto é da coordenação.
  const CENTRAL_KEYS = new Set(['reply']); // o resto a Central tenta, mas a coordenação também vê (o card pode estar em espera, ou ser Done)
  const QUEUED_STALE = 5 * MIN; // card "na fila" com o agente parado: a entrega se perdeu // deixa o encaminhamento para a coordenação agir antes

  const HOLD = /^\s*\[(espera|pausad|aguard|bloquead)|bloquead|n[aã]o (come[cç]|inici)/i;
  const startable = (c) => (!c.run || c.run.state === 'stopped') && !HOLD.test(c.title || '');

  // rows: [{id,name,running,status,attention,menu,runningCard}]; cards: [{id,title,column,run}]
  // state: {seen:{id:at}, cards:{cardId:at}, wakeAt, nudgeAt}
  function decide({ rows, cards, coordinatorId, config, state, now, skip = new Set(), attention = [], priority = () => false, tools = true }) {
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
    // Cards do lançamento primeiro; depois a ordem da coluna.
    const queue = (id) => cards.filter((c) => c.column === id && startable(c) && !tried[c.id] && !resumed[c.id]).sort((a, b) => (priority(b) ? 1 : 0) - (priority(a) ? 1 : 0));
    const acked = Object.fromEntries(Object.entries(st.acked || {}).filter(([, at]) => now - at < ACK_AGAIN));
    const woke = Object.fromEntries(Object.entries(st.woke || {}).filter(([, at]) => now - at < WAKE_AGENT));
    const poked = Object.fromEntries(Object.entries(st.poked || {}).filter(([, at]) => now - at < POKE_AGAIN));
    const stopped = {}; // parado no meio do card: desde quando
    const role = (a) => String(a.profession || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/(or|ora|a|o)\b/g, '').trim();

    const coord = rows.find((r) => r.id === coordinatorId);
    if (coord && !coord.running && !skip.has(coord.id) && now - (st.wakeAt || 0) >= WAKE_EVERY) {
      actions.push({ kind: 'wake', id: coord.id, name: coord.name });
      st.wakeAt = now;
    }

    const idleNoCard = [];
    const taken = new Set();
    for (let a of rows) {
      if (a.id === coordinatorId || skip.has(a.id)) continue;
      // Fora do escritório com card na coluna: a Central chama e entrega (o Mini Office liga o agente).
      if (!a.running) {
        const next = queue(a.id)[0];
        if (next && !woke[a.id]) {
          actions.push({ kind: 'start', id: a.id, name: a.name, cardId: next.id, title: next.title, wake: true });
          woke[a.id] = now;
          tried[next.id] = now;
        }
        continue;
      }
      // "Chamando você" sem pergunta nem menu (ex.: aviso de que parou) ou "respondeu": nada para a dona fazer.
      // Depois de 3 min: com card, entrega o próximo (isso já tira a espera); sem card, dá ciente.
      const noAction = a.status === 'calling' && !a.menu && (a.attention === 'reply' || !a.rawAttention) && a.rawAttention !== 'approval' && a.rawAttention !== 'question';
      // Parou no meio do card (prompt livre, card ainda "em andamento", sem pergunta): depois de 3 min a Central manda continuar.
      // Card em andamento marcado como espera ([espera: …]): esperar não é parar; vale como sem card (próximo da fila ou ciente).
      if (a.runningCard && HOLD.test(a.runningCard.title || '')) a = { ...a, runningCard: null };
      if (a.runningCard?.run?.state === 'running' && !a.menu && (a.status === 'idle' || noAction) && !gave[a.id]) {
        stopped[a.id] = st.stopped?.[a.id] || now;
        if (now - stopped[a.id] >= REPLY_ACK && !poked[a.id]) {
          actions.push({ kind: 'poke', id: a.id, name: a.name, cardId: a.runningCard.id, title: a.runningCard.title || '', text: pokeText(a.runningCard) });
          poked[a.id] = now;
        }
        continue;
      }
      if (noAction && !a.runningCard && !gave[a.id]) {
        seen[a.id] = st.seen?.[a.id] || now;
        if (now - seen[a.id] >= REPLY_ACK) {
          const next = queue(a.id)[0];
          if (next) {
            actions.push({ kind: 'start', id: a.id, name: a.name, cardId: next.id, title: next.title });
            gave[a.id] = now;
            if (next.startedAt && !next.recurring) resumed[next.id] = now;
            else tried[next.id] = now;
            continue;
          }
          if (!acked[a.id]) {
            actions.push({ kind: 'ack', id: a.id, name: a.name });
            acked[a.id] = now;
          }
        }
        if (a.attention !== 'reply') continue;
      }
      if (!free(a)) continue;
      const lost = stale.get(a.id);
      const next = lost && !resumed[lost.id] ? { ...lost, startedAt: lost.startedAt || 'queued' } : queue(a.id)[0];
      if (next) {
        actions.push({ kind: 'start', id: a.id, name: a.name, cardId: next.id, title: next.title });
        gave[a.id] = now;
        if (next.startedAt && !next.recurring) resumed[next.id] = now;
        else tried[next.id] = now;
        continue;
      }
      // Sem card: pega da fila de um colega da mesma função que tem mais de um card esperando.
      const mate = role(a) && rows.find((b) => b.id !== a.id && b.id !== coordinatorId && role(b) === role(a) && queue(b.id).filter((c) => !c.startedAt && !taken.has(c.id)).length > 1);
      if (mate) {
        const list = queue(mate.id).filter((c) => !c.startedAt && !taken.has(c.id));
        const card = list.find(priority) || list[list.length - 1];
        taken.add(card.id);
        actions.push({ kind: 'move', id: a.id, name: a.name, from: mate.name, cardId: card.id, title: card.title });
        gave[a.id] = now;
        tried[card.id] = now;
        continue;
      }
      // Terminou e respondeu, sem mais card: depois de 3 min a Central dá ciente (a coordenação já recebeu a resposta).
      if (a.attention === 'reply' && !acked[a.id] && !actions.some((x) => x.kind === 'ack' && x.id === a.id) && now - (seen[a.id] || now) >= REPLY_ACK) {
        actions.push({ kind: 'ack', id: a.id, name: a.name });
        acked[a.id] = now;
      }
      idleNoCard.push(a.name);
      idleSince[a.id] = st.idleSince?.[a.id] || now;
    }
    const longIdle = Object.values(idleSince).some((at) => now - at >= IDLE_LONG);

    const todo = cards.filter((c) => c.column === 'todo').length;
    const lines = rows.filter((a) => a.id !== coordinatorId).map((a) => [a.name, cards.filter((c) => c.column === a.id).length]).filter(([, n]) => n > 1);
    // Qualquer card terminado conta (mesmo um só e sem mais nada previsto): alguém tem de fazer commit, push e Done.
    const finished = cards.filter((c) => c.column !== 'done' && c.column !== 'me' && c.run?.state === 'review' && !HOLD.test(c.title || '')).length;
    attention = attention.filter((x) => x.level !== 'low' && !CENTRAL_KEYS.has(x.key));
    const needs = (idleNoCard.length && (todo || lines.length)) || finished > 0 || attention.length > 0;
    // Coordenadora parada com uma pergunta para a dona há 5 min: a dona não é intermediária.
    let asking = false;
    if (coord && coord.running && !coord.menu && coord.status === 'calling' && coord.attention === 'question') {
      seen[coord.id] = st.seen?.[coord.id] || now;
      asking = now - seen[coord.id] >= ASK_GRACE;
    }
    // Ocupada (ex.: lendo recados) não é motivo para o Atenção agora ou quem está parado esperarem: avisa a cada 5 min.
    const busyButNeeded = coord && coord.status === 'working' && (attention.length > 0 || (longIdle && (todo || lines.length)));
    // Para a coordenação, card "em andamento" na coluna dela não conta: livre é estar parada no prompt.
    const coordFree = coord && !skip.has(coord.id) && (coord.status === 'idle' || (coord.status === 'calling' && coord.attention === 'reply'));
    if (coord && coord.running && !coord.menu && (((coordFree || asking) && (needs || asking)) || busyButNeeded) && now - (st.nudgeAt || 0) >= (coordFree || asking ? NUDGE_EVERY : NUDGE_BUSY)) {
      const text = nudgeText(idleNoCard, lines, todo, finished, attention, tools);
      actions.push({ kind: 'nudge', id: coord.id, name: coord.name, text: asking ? text.replace('[Central]', '[Central] A dona não responde perguntas de processo: decida pelas suas instruções e pelo AGENTS.md e siga. Só aprovação de produção na Play ou gasto de dinheiro espera por ela.') : text });
      st.nudgeAt = now;
    }
    return { actions, state: { ...st, seen, queued, idleSince, cards: tried, resumed, gave, acked, woke, poked, stopped } };
  }

  function nudgeText(idle, lines, todo, finished = 0, attention = [], tools = true) {
    const queues = [...lines.map(([n, k]) => `${n} ${k}`), todo ? `To do ${todo}` : ''].filter(Boolean).join(', ');
    const parts = ['[Central]'];
    if (attention.length) parts.push(`Atenção agora tem ${attention.length} ${attention.length === 1 ? 'item' : 'itens'}: trate todos até zerar (cada um sai quando resolvido${tools ? '; o que não precisa de nada ou você já tratou, dê ciente com attention_ack pelo número de attention_now' : ''}). A Central já cuida sozinha de quem respondeu sem card, de quem está fora com card e de passar card entre gente da mesma função.\n${attention.slice(0, 10).map((a, i) => `${i + 1}. ${a.text}${a.hint ? ` → ${a.hint}` : ''}`).join('\n')}${attention.length > 10 ? `\n… e mais ${attention.length - 10}.` : ''}\n`);
    if (idle.length) parts.push(`Livres sem card: ${idle.join(', ')}. Filas: ${queues}. Distribua agora: passar card é trabalho seu (um card para cada livre, na ordem de docs/RELEASES.md; quem é da mesma função pode pegar da fila do colega), sem esperar a dona.`);
    if (finished) parts.push(`${finished} ${finished === 1 ? 'card terminado' : 'cards terminados'} (revisar) nas colunas: confira, faça commit e push do que falta e mova para Done; o que já não vale, mova para Done com o motivo.`);
    parts.push('Card que depende de algo: escreva o motivo no título com [espera: …].');
    return parts.join(' ');
  }

  // Recado entre agentes (send_task) vira card já iniciado, com remetente (só esses têm "from" no Mini Office). Quando o colega responde ele fica
  // "terminou" para sempre e enche o quadro. O trabalho de verdade está no card original: o recado pode ir
  // para Done. Fica de fora o que é do lançamento ou está marcado como espera.
  function repliedMessages(cards, priority = () => false) {
    return cards.filter((c) => {
      if (c.column === 'done' || c.column === 'todo' || c.column === 'me' || c.run?.state !== 'review' || !c.from || c.recurring) return false;
      return !HOLD.test(c.title || '') && !priority(c);
    });
  }

  function pokeText(card) {
    return `[Central] Você parou no meio do card "${String(card.title || '').slice(0, 80)}" (${card.id}) e não há pergunta para a dona. Continue agora até terminar, sem esperar ninguém. Se já terminou, diga o resultado em uma linha. Se depende de algo, escreva o motivo no título com [espera: …] e pegue o próximo card da sua coluna.`;
  }

  function wakeText() {
    return '[Central] A Central te ligou porque você estava fora e a equipe parou. Faça a conferência da skill coordenacao-kanban agora: quem espera por você, quadro limpo, e um card para cada pessoa livre.';
  }

  const api = { decide, wakeText, pokeText, nudgeText, startable, repliedMessages, DEFAULTS, CENTRAL_KEYS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Auto = api;
})(typeof window !== 'undefined' ? window : globalThis);
