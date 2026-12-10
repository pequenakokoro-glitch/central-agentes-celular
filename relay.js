// Encaminhar para a coordenação: quem fica "Aguardando você" (resposta nova ou pergunta) por alguns
// minutos tem o final da tela mandado para a coordenadora (ex.: Elisa), que resolve ou repassa.
// Pedidos de permissão (menu) também vão, se a dona deixar (approvals): a coordenadora responde com a
// ferramenta answer_permission (bin/mcp-equipe.js, CENTRAL_TOOLS=coordinator).
// Puro: recebe o time e devolve o que fazer; quem chama faz as chamadas.
(function (root) {
  const MIN = 60 * 1000;
  const DEFAULTS = { enabled: false, minutes: 0, escalate: 30, approvals: true };

  // O Mini Office marca quem espera a dona: 'reply' (terminou e respondeu), 'question' (pergunta) ou
  // 'approval' (permissão, com menu). Permissão só vai com approvals ligado.
  const isApproval = (a) => !!a.menu || a.attention === 'approval';
  const waits = (a, approvals = DEFAULTS.approvals) => !!a.running && (isApproval(a) ? !!approvals : a.attention === 'reply' || a.attention === 'question');

  function decide({ team, coordinatorId, config, state, now, waitingSince }) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const sent = { ...(state?.sent || {}) };
    const escalated = { ...(state?.escalated || {}) };
    const out = { send: [], escalate: [], startCoordinator: false, coordinatorBusy: false };
    // Quem parou de esperar sai da memória.
    for (const id of Object.keys(sent)) if (!waitingSince.has(id)) delete sent[id];
    for (const id of Object.keys(escalated)) if (!waitingSince.has(id)) delete escalated[id];
    if (!cfg.enabled || !coordinatorId) return { ...out, state: { sent, escalated } };

    const coord = team.find((a) => a.id === coordinatorId);
    const ready = [];
    for (const a of team) {
      if (a.id === coordinatorId || !waits(a, cfg.approvals)) continue;
      const since = waitingSince.get(a.id);
      if (!since) continue;
      if (sent[a.id] === since) {
        if (now - since >= cfg.escalate * MIN && escalated[a.id] !== since) {
          escalated[a.id] = since;
          out.escalate.push({ id: a.id, name: a.name, since });
        }
        continue;
      }
      if (now - since >= cfg.minutes * MIN) ready.push({ id: a.id, name: a.name, profession: a.profession, since, approval: isApproval(a) });
    }
    if (ready.length) {
      if (!coord || !coord.running) out.startCoordinator = true;
      else if (!(coord.status === 'idle' || (coord.status === 'calling' && coord.attention === 'reply' && !coord.menu))) out.coordinatorBusy = true; // trabalhando, perguntando ou pedindo permissão à dona: tenta depois
      else {
        out.send = ready;
        for (const r of ready) sent[r.id] = r.since;
      }
    }
    return { ...out, state: { sent, escalated } };
  }

  // A tela do agente pode vir como texto ou como objeto (versões novas do Mini Office): vira texto.
  const screenText = (s) => {
    if (s === null || s === undefined) return '';
    if (typeof s === 'string') return s;
    if (typeof s === 'number') return String(s);
    if (Array.isArray(s)) return s.map(screenText).join('\n');
    for (const k of ['text', 'plain', 'content', 'lines', 'rows', 'output', 'tail', 'screen']) if (s[k] !== undefined && s[k] !== null) return screenText(s[k]);
    return Object.values(s).filter((v) => typeof v === 'string' || Array.isArray(v)).map(screenText).join('\n');
  };

  function message(items, coordName, tools = true) {
    const parts = items.map((i) => {
      const mins = Math.max(1, Math.round((i.now - i.since) / MIN));
      const tail = screenText(i.screen).split('\n').map((l) => l.trimEnd()).filter((l, n, all) => l || (n > 0 && all[n - 1])).slice(-15).join('\n').trim();
      const menu = i.menu?.options?.length ? `\nPEDIDO DE PERMISSÃO${i.menu.question ? `: ${i.menu.question}` : ''}\n${i.menu.options.map((o) => `  ${o.n}. ${o.label ?? o.text}`).join('\n')}${tools ? `\n(id para answer_permission: ${i.id})` : ''}` : '';
      return `— ${i.name}${i.profession ? ` (${i.profession})` : ''}, esperando há ${mins} min. Final da tela:\n${tail || '(tela vazia)'}${menu}`;
    });
    return [
      `[Central] ${coordName ? coordName + ', q' : 'Q'}uem está parado esperando resposta e a dona do app ainda não respondeu:`,
      '',
      parts.join('\n\n'),
      '',
      'Você coordena: se o próximo passo é de alguém do time (repassar card, pedir conferência, decidir a ordem, responder uma dúvida do fluxo), resolva agora com send_task ou pelo quadro. Para responder a quem está esperando, mande um send_task para essa pessoa.',
      items.some((i) => i.menu?.options?.length) ? !tools ? 'Pedido de permissão: você não tem como responder daqui; fica com a dona. Não procure ferramenta para isso.' : 'Pedido de permissão: responda com a ferramenta answer_permission (agent_id e o número da opção). Aprove o que é seguro e está dentro das regras do projeto; recuse o que apaga coisas, sai da pasta do projeto, publica, envia para a main/produção, paga ou mexe em dados pessoais, e deixe esses para a dona.' : null,
      'Se só a dona pode decidir (publicar, pagar, algo sensível ou de saúde mental), não decida por ela: deixe um resumo de uma linha para ela e siga.',
    ].filter((x) => x !== null).join('\n');
  }

  const api = { DEFAULTS, decide, message, waits };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Relay = api;
})(typeof window !== 'undefined' ? window : globalThis);
