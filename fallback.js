// Reserva quando o limite acaba: Claude -> Codex -> IA gratuita; Codex -> Claude emprestado (até 70%, coordenação até 90%) -> IA gratuita (OpenCode com modelos grátis, como
// "Outra CLI" do Mini Office) -> modelo local (Ollama). Se um modelo grátis bate limite, passa para o
// próximo da lista. Quando o limite pago volta, o agente volta para a ferramenta de antes.
// Aqui só a decisão (sem tela e sem rede), para dar para testar. Quem executa é o app.js,
// pela porta do celular do Mini Office (perfil do agente).
'use strict';

const Fallback = (() => {
  const DEFAULTS = {
    enabled: false,
    threshold: 95, // % de uso da janela de 5 h ou de 7 dias que conta como "acabou"
    chain: true, // tenta o Codex antes da IA gratuita
    codexModel: '', // vazio = padrão do Mini Office
    freeCommand: '', // vazio = o lançador da Central (bin/ia-gratuita.js), que o app preenche
    freeModels: ['opencode/deepseek-v4.1-flash-free', 'opencode/glm-5.3-flash-free', 'opencode/big-pickle', 'opencode/mimo-v2.6-flash-free', 'ollama/qwen2.5-coder:7b'],
    restore: true, // volta quando o limite reinicia
    // Codex acabou: quem usa Codex pega o Claude emprestado enquanto sobra limite para quem já usa Claude (os desenvolvedores).
    claudeModel: 'sonnet',
    borrowOthers: 70, // % de uso do Claude até onde um agente do Codex pode emprestar
    borrowCoord: 90, // a coordenação tem prioridade: fica no Claude até 90%
  };

  const PAID = ['claude', 'codex'];

  // Uso da conta de um provedor: a maior % entre as contas dele que ainda não reiniciaram.
  // Sem dado nenhum = desconhecido (null): não troca por causa dele.
  function usageOf(provider, accounts, now) {
    let top = null;
    for (const [key, info] of Object.entries(accounts || {})) {
      const p = info?.provider || (key.replace(/^\./, '').startsWith('codex') ? 'codex' : 'claude');
      if (p !== provider) continue;
      for (const w of Object.values(info?.windows || {})) {
        if (!w || !Number.isFinite(w.percent)) continue;
        if (w.resetsAt && w.resetsAt <= now) continue;
        top = Math.max(top ?? 0, w.percent);
      }
    }
    return top;
  }

  function exhausted(provider, accounts, now, threshold) {
    const u = usageOf(provider, accounts, now);
    return u !== null && u >= threshold;
  }

  function fieldsFor(target, original, cfg) {
    if (target === 'claude' && original.provider !== 'claude') return { provider: 'claude', model: cfg.claudeModel || '', effort: '' };
    if (target === 'codex') return { provider: 'codex', model: cfg.codexModel || '', effort: original.effort || '' };
    if (target === 'custom') return { provider: 'custom', model: cfg.freeModels?.[0] || '', effort: '', command: cfg.freeCommand };
    return { provider: original.provider, model: original.model || '', effort: original.effort || '', command: original.command || '' };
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

  // Texto na tela que indica limite/cota de um modelo grátis.
  const QUOTA = /(rate.?limit|quota|too many requests|\b429\b|resource.?exhausted|limit (reached|exceeded)|usage limit|free (tier|usage) (limit|exhausted)|insufficient (credits|balance)|model (is )?(not available|unavailable|deprecated))/i;
  const quotaOnScreen = (screen) => QUOTA.test(screenText(screen).split('\n').slice(-25).join('\n'));

  // Aviso informativo que só espera Enter (não é pergunta nem permissão): a Central aperta Enter.
  // Ex.: o aviso do Claude sobre o auto mode quando passa pela reserva (localhost:20128).
  const NOTICE_KEY = /Enter to continue\s*·\s*Esc to cancel/i;
  const NOTICE_SAFE = /(auto mode|classifier|We're changing|What's new|release notes|novidades)/i;
  const DANGER = /(do you want to|allow (this|once|always|all)|yes, and don't ask|trust (this|the) folder|\bdelete\b|apagar|bash\(|run (this|the) command)/i;
  const noticeOnScreen = (screen) => {
    const tail = screenText(screen).split('\n').slice(-30).join('\n');
    return NOTICE_KEY.test(tail) && NOTICE_SAFE.test(tail) && !DANGER.test(tail);
  };
  // Tela parada esperando uma tecla, sem menu numerado (para mostrar ⏎ e Esc em destaque).
  const waitsKey = (screen) => /(Enter to (continue|confirm|select)|Press Enter|Esc to (cancel|interrupt))/i.test(screenText(screen).split('\n').slice(-8).join('\n'));

  // agents: [{ id, name, provider, model, effort, command, status }]
  // quotaHit: ids dos agentes na reserva cuja tela mostra limite do modelo grátis.
  // state: { [id]: { original: {provider, model, effort, command}, on: 'codex'|'custom', at } }
  // Devolve as trocas a fazer: [{ id, name, to: 'codex'|'custom'|'restore', reason, fields }]
  // reserve: o modo reserva do Broto (OmniRoute) por ferramenta, { codex: { on, until } }: ligado = o limite daquela ferramenta acabou.
  function decide({ agents, accounts, state = {}, config = {}, now = Date.now(), quotaHit = new Set(), reserve = {}, coordinatorId = null }) {
    const cfg = { ...DEFAULTS, ...config };
    if (!cfg.enabled) return [];
    const out = [];
    const ex = (p) => exhausted(p, accounts, now, cfg.threshold) || !!(reserve?.[p]?.on && (!reserve[p].until || reserve[p].until > now));
    const claudeUse = () => usageOf('claude', accounts, now) ?? 0;
    const borrowMax = (a) => (a.id === coordinatorId ? cfg.borrowCoord : cfg.borrowOthers);
    // Margem de 10 pontos para começar a emprestar: não fica trocando de ferramenta a cada oscilação da janela de 5 h.
    const canBorrow = (a, margin = 0) => !ex('claude') && claudeUse() < borrowMax(a) - margin;
    for (const a of agents || []) {
      if (a.status === 'working' || a.status === 'calling') continue; // não corta ninguém no meio
      const s = state[a.id];
      if (!s) {
        if (!PAID.includes(a.provider) || !ex(a.provider)) continue;
        const original = { provider: a.provider, model: a.model || '', effort: a.effort || '', command: a.command || '' };
        if (a.provider === 'codex') {
          // Codex acabou: Claude emprestado se sobra limite; senão fica no Codex (o modo reserva leva para a IA gratuita).
          if (canBorrow(a, 10)) out.push({ id: a.id, name: a.name, to: 'claude', reason: 'codexOut', original, fields: fieldsFor('claude', original, cfg) });
          else if (!reserve?.codex?.on) out.push({ id: a.id, name: a.name, to: 'custom', reason: 'codexOut', original, fields: fieldsFor('custom', original, cfg) });
          continue;
        }
        const to = cfg.chain && !ex('codex') ? 'codex' : 'custom';
        out.push({ id: a.id, name: a.name, to, reason: `${a.provider}Out`, original, fields: fieldsFor(to, original, cfg) });
        continue;
      }
      // Já está na reserva.
      if (a.provider !== s.on) continue; // alguém trocou à mão: não brigamos com isso
      if (cfg.restore && !ex(s.original.provider)) {
        out.push({ id: a.id, name: a.name, to: 'restore', reason: 'back', original: s.original, fields: fieldsFor('restore', s.original, cfg) });
      } else if (s.on === 'claude' && s.original.provider === 'codex' && !canBorrow(a)) {
        // O Claude emprestado chegou no limite de quem empresta: devolve para o Codex (reserva gratuita); os desenvolvedores ficam com o resto.
        out.push({ id: a.id, name: a.name, to: 'restore', reason: 'claudeFull', original: s.original, fields: fieldsFor('restore', s.original, cfg) });
      } else if (s.on === 'codex' && ex('codex')) {
        out.push({ id: a.id, name: a.name, to: 'custom', reason: 'codexOut', original: s.original, fields: fieldsFor('custom', s.original, cfg) });
      } else if (s.on === 'custom' && quotaHit.has(a.id)) {
        // O modelo grátis bateu limite: o próximo da lista (dá a volta; o último costuma ser o local).
        const list = cfg.freeModels || [];
        const i = list.indexOf(a.model);
        const next = list[(i + 1) % list.length];
        if (list.length > 1 && next && next !== a.model) {
          out.push({ id: a.id, name: a.name, to: 'nextFree', reason: 'freeOut', original: s.original, fields: { provider: 'custom', model: next, effort: '', command: cfg.freeCommand } });
        }
      }
    }
    return out;
  }

  return { decide, usageOf, exhausted, quotaOnScreen, noticeOnScreen, waitsKey, screenText, DEFAULTS };
})();

if (typeof module !== 'undefined') module.exports = Fallback;
