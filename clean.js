// Conversa nova automática: quando a sessão de um agente fica grande (cada pedido reenvia tudo e
// gasta muitos tokens), a Central pede um bilhete de passagem nas notas, encerra e liga o agente
// numa conversa nova e manda ele continuar pelo bilhete. Só com o agente livre e sem card no meio.
(function (root) {
  const MB = 1024 * 1024;
  const SEC = 1000;
  const DEFAULTS = { enabled: false, mb: 4 };
  const ASK_TIMEOUT = 15 * 60 * SEC;
  const COOLDOWN = 60 * 60 * SEC;

  const free = (a) => a.running && !a.menu && (a.status === 'idle' || (a.status === 'calling' && a.attention === 'reply'));

  // team: linhas da Central ({id,name,running,status,attention,menu,runningCard}); sizes: {id:{bytes}}
  // state: {id:{phase:'asked',at}}; done: {id: quando limpou}; skip: Set de ids (reserva etc.)
  function decide({ team, sizes, config, state, done, now, skip = new Set() }) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const next = { ...(state || {}) };
    const actions = [];
    for (const [id, s] of Object.entries(next)) {
      const a = team.find((x) => x.id === id);
      if (!a || now - s.at > ASK_TIMEOUT) {
        delete next[id];
        actions.push({ id, step: 'abort' });
      } else if (s.phase === 'asked' && now - s.at >= 30 * SEC && free(a)) {
        delete next[id];
        actions.push({ id, name: a.name, step: 'restart' });
      }
    }
    if (!cfg.enabled) return { actions, state: next };
    for (const a of team) {
      if (next[a.id] || actions.some((x) => x.id === a.id) || skip.has(a.id)) continue;
      if (done?.[a.id] && now - done[a.id] < COOLDOWN) continue;
      const bytes = sizes?.[a.id]?.bytes || 0;
      if (bytes < cfg.mb * MB || !free(a) || a.runningCard) continue;
      next[a.id] = { phase: 'asked', at: now };
      actions.push({ id: a.id, name: a.name, step: 'ask', mb: Math.round((bytes / MB) * 10) / 10 });
    }
    return { actions, state: next };
  }

  const askText = (name, mb) =>
    `[Central] Sua conversa ficou grande (${mb} MB) e cada pedido reenvia tudo, gastando muitos tokens. Vou abrir uma conversa nova para você. Antes, escreva seu bilhete de passagem (siga a skill bilhete-de-passagem, se o projeto tiver) numa nota do escritório chamada "Bilhete — ${name}" com edit_notes, trocando o bilhete antigo se já existir: o que está fazendo, onde parou, próximos passos, arquivos, ramos e decisões. Não comece trabalho novo. Responda só: bilhete pronto.`;
  const resumeText = (name) =>
    `[Central] Conversa nova (a anterior ficou grande demais e gastava muitos tokens). Leia sua nota "Bilhete — ${name}" com read_notes e continue de onde parou.`;

  const api = { DEFAULTS, decide, askText, resumeText, free };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Clean = api;
})(typeof window !== 'undefined' ? window : globalThis);
