// Central dos Agentes: a tela.
// Histórico (quadro, horas, consumo da conta) vem dos arquivos do Mini Office; status ao vivo,
// tokens e ações vêm da porta do celular do Mini Office (Link). Sem ela, fica em "só leitura".
'use strict';

(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const MIN = 60000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const IDLE_KEYS = new Set(['idle', 'waiting', 'arrived']);

  // ---------- Estado ----------
  let files = null; // o que o main leu da pasta do Mini Office
  let config = {};
  let live = null; // /api/state
  let liveAt = 0; // quando o /api/state respondeu pela última vez
  const LIVE_STALE = 70 * 1000;
  const BUSY_SCREEN = /esc to interrupt|\bWorking \(\d/i;
  const screenBusy = new Map(); // agente -> quando a tela mostrou que ele está trabalhando
  const screenSig = new Map(); // agente -> {sig, at}: tela sem os números, para ver se está andando
  const unstuckAt = new Map();
  const RUNNING_CMD = /Running…|Running\.\.\.|• Running|\bnpm (test|run)\b|node scripts\/qa|gradlew|playwright/i; // teste ou build rodando: espera mais
  const STUCK_MS = 5 * 60000; // 5 min com a tela parada; 20 min seguidos no mesmo trabalho também conta
  const liveFresh = () => !!live && Link.status() === 'on' && Date.now() - liveAt < LIVE_STALE;
  let liveBoards = null; // /api/boards
  const tokens = { today: new Map(), week: new Map(), at: 0 };
  const waitingSince = new Map();
  const relaySince = new Map(); // quem está esperando a dona (resposta nova ou pergunta) desde quando
  // Som: as mesmas notas do Mini Office. Resposta nova (terminou): duas notas; pergunta ou permissão: três.
  const lastAttention = new Map();
  let soundReady = false;
  let audioCtx = null;
  function chime(kind = 'reply') {
    if (config.sound === false) return;
    try {
      audioCtx ||= new AudioContext();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const notes = kind === 'reply' ? [784, 1047] : [880, 659, 880];
      const t0 = audioCtx.currentTime;
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const at = t0 + i * 0.13;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.45);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(at);
        osc.stop(at + 0.5);
      });
    } catch {}
  }
  function soundChanges(list) {
    let play = null;
    for (const a of list) {
      const now = a.running ? a.attention || null : null;
      const before = lastAttention.get(a.id) || null;
      if (soundReady && now && now !== before) play = play === 'urgent' || now !== 'reply' ? 'urgent' : 'reply';
      lastAttention.set(a.id, now);
    }
    if (live) soundReady = true; // a primeira leitura ao vivo só anota, não toca
    if (play) chime(play);
  }
  let result = null;
  let tab = 'overview';
  let days = 7;
  let officeCwd = null;
  let drawerId = null;
  let agentSort = { key: 'status', dir: 1 };
  const notified = new Map(); // chave do alerta -> quando avisou

  // ---------- Helpers ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const btn = (text, onclick, cls = '', title, disabled = false) => h('button', { type: 'button', class: cls, onclick, title, disabled }, text);

  function dur(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
    const m = Math.round(ms / MIN);
    if (m < 1) return '< 1 min';
    if (m < 60) return `${m} min`;
    const hh = Math.floor(m / 60);
    if (hh < 48) return `${hh} h ${String(m % 60).padStart(2, '0')}`;
    return `${hh.toLocaleString('pt-BR')} h`;
  }
  function tok(n) {
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k`;
    return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
  }
  const num = (n, d = 0) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('pt-BR', { maximumFractionDigits: d, minimumFractionDigits: 0 }));
  const ago = (ms) => (ms === null || ms === undefined ? 'nunca' : `há ${dur(ms)}`);

  function toast(text, error = false) {
    const el = $('#toast');
    el.textContent = text;
    el.classList.toggle('error', error);
    el.classList.remove('hidden');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('hidden'), 4500);
  }

  const ERRORS = {
    notFound: 'O Mini Office não achou isso: o item não existe mais ou essa função precisa do Mini Office atualizado.',
    offline: 'Sem conexão com o Mini Office. Abra o Mini Office e ligue Ajustes → Celular.',
    timeout: 'O Mini Office demorou para responder.',
    busy: 'Esse agente já está recebendo outra entrega.',
    notRunning: 'Esse agente não está no escritório.',
    noMenu: 'Não há mais um menu aberto na tela dele.',
    menuMoved: 'A tela mudou no meio da escolha. Confira e tente de novo.',
    noOption: 'Essa opção não está mais na tela.',
    noWindow: 'A janela do Mini Office precisa estar aberta para isso.',
    folderMissing: 'A pasta desse agente não existe mais.',
    notReady: 'O agente não ficou pronto a tempo.',
    empty: 'Escreva alguma coisa antes de mandar.',
    noOffice: 'Escritório não encontrado.',
    failed: 'Não deu certo. Tente de novo.',
  };
  const errText = (e) => ERRORS[e] || ERRORS.failed;

  async function act(path, body, okText) {
    const r = await Link.api(path, body);
    if (r.error) {
      toast(errText(r.error), true);
      return null;
    }
    if (okText) toast(okText);
    setTimeout(refreshLive, 600);
    return r;
  }

  // ---------- Dados ----------
  function offices() {
    return (files?.offices || []).filter((o) => o.cwd);
  }
  function officeAgents() {
    const order = files?.agentOrder || [];
    const pos = (id) => {
      const i = order.indexOf(id);
      return i < 0 ? 1e6 : i;
    };
    return (files?.agents || []).filter((a) => a.cwd === officeCwd).sort((a, b) => pos(a.id) - pos(b.id));
  }
  function officeCards() {
    const fromFile = offices().find((o) => o.cwd === officeCwd)?.cards || [];
    // O quadro ao vivo traz o status da execução na hora; o arquivo traz quem concluiu.
    const liveOffice = liveBoards?.offices?.find((o) => o.cwd === officeCwd);
    if (!liveOffice) return fromFile;
    const byId = new Map(fromFile.map((c) => [c.id, c]));
    return liveOffice.cards.map((c) => ({
      ...(byId.get(c.id) || {}),
      id: c.id,
      title: c.title,
      column: c.column,
      createdAt: c.createdAt || byId.get(c.id)?.createdAt || null,
      doneAt: c.doneAt || byId.get(c.id)?.doneAt || null,
      from: c.from || byId.get(c.id)?.from || null,
      hasDetails: c.hasDetails,
      startedAt: c.startedAt || null,
      recurring: !!c.recurring,
      run: c.run ? { state: c.run, at: c.runAt, tokens: c.tokens } : null,
    }));
  }

  function liveAgent(id) {
    return live?.agents?.find((a) => a.id === id) || null;
  }

  function statusOf(a) {
    // Estado velho (conexão caiu ou o Mini Office parou de responder) não vira "livre": mostra "—".
    if (!liveFresh()) return { status: 'unknown', running: false };
    const l = liveAgent(a.id);
    if (!l) return { status: 'away', running: false };
    if (!l.running) return { status: 'away', running: false, l };
    const key = l.activity?.key;
    // Mesmo critério do Mini Office: "respondeu" (reply) não é chamar. No Codex a marca fica mesmo depois
    // que ele volta a trabalhar, e aí o painel mostrava 0 trabalhando.
    const calling = key === 'approval' || key === 'calling' || l.attention === 'approval' || l.attention === 'question' || l.menu;
    if (calling) return { status: 'calling', running: true, l };
    if (Date.now() - (screenBusy.get(a.id) || 0) < 3 * MIN) return { status: 'working', running: true, l }; // visto trabalhando na tela
    if ((!key || IDLE_KEYS.has(key)) && !l.background) return { status: l.attention === 'reply' ? 'calling' : 'idle', running: true, l };
    return { status: 'working', running: true, l };
  }

  function team() {
    return officeAgents().map((a) => {
      const s = statusOf(a);
      const l = s.l;
      let attention = s.status === 'working' ? null : l?.attention || null; // marca velha de "respondeu" com ele já trabalhando
      if (s.status === 'calling' && !attention) attention = l?.menu || l?.activity?.key === 'approval' ? 'approval' : 'question';
      return {
        id: a.id,
        name: a.name,
        profession: a.profession,
        provider: a.provider,
        model: a.model,
        status: s.status,
        running: s.running,
        attention: s.running ? attention : null,
        rawAttention: s.running ? l?.attention || null : null, // o que o Mini Office marcou (sem marca + "chamando" = aviso sem pergunta)
        menu: !!l?.menu,
        doing: l?.running && l.activity && !IDLE_KEYS.has(l.activity.key) ? `${l.activity.emoji || ''} ${l.activity.text || ''}`.trim() : '',
        task: l?.task || a.task || null,
        stuck: null,
      };
    });
  }

  function compute() {
    if (!files) return;
    const list = team();
    const now = Date.now();
    for (const a of list) {
      if (a.status === 'calling') waitingSince.has(a.id) || waitingSince.set(a.id, now);
      else waitingSince.delete(a.id);
      if (Relay.waits(a, relayCfg().approvals)) relaySince.has(a.id) || relaySince.set(a.id, now);
      else relaySince.delete(a.id);
    }
    soundChanges(list);
    result = Metrics.compute({
      now,
      days,
      cards: officeCards(),
      agents: list,
      clock: files.clock,
      tokensToday: tokens.today,
      tokensWeek: tokens.week,
      accounts: files.usage,
      goals: config.goals || {},
      coordinatorName: coordinator()?.name || null,
      waitingSince,
      live: Link.status() === 'on',
    });
    // Itens com "ciente" (da dona, da coordenação ou da Central) saem da lista por 12 h, ou até mudarem.
    const acks = config.attentionAck || {};
    if (result && Object.keys(acks).length) result.attention = result.attention.filter((a) => !(Date.now() - (acks[attSig(a)] || 0) < ACK_TTL));
    result.team = list;
    if (config.autoDone) {
      result.insights = result.insights.filter((i) => i.key !== 'reviewPile');
      result.attention = result.attention.filter((i) => i.key !== 'cardReview');
    }
    alertIfNeeded();
    setTimeout(runFallback, 0);
    setTimeout(runRelay, 0);
  }

  async function readFiles() {
    files = await window.central.read();
    if (!officeCwd || !offices().some((o) => o.cwd === officeCwd)) {
      const counts = offices().map((o) => [o.cwd, (files.agents || []).filter((a) => a.cwd === o.cwd).length + o.cards.length]);
      officeCwd = config.office && offices().some((o) => o.cwd === config.office) ? config.office : counts.sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    if (files.remote) Link.start(files.remote);
    render();
  }

  async function refreshLive() {
    if (Link.status() !== 'on') return render();
    const [state, boards] = await Promise.all([Link.api('/api/state'), Link.api('/api/boards')]);
    if (!state.error) (live = state), (liveAt = Date.now());
    if (!boards.error) liveBoards = boards;
    render();
    teamTools.deliverReplies(liveBoards).then(autoDone).catch(() => {});
    phoneChanged();
  }

  // Concluir sozinho: a dona não revisa card por card. Card que terminou (revisar) vai para Concluído
  // depois de 1 min, menos os de espera da coordenação ("[espera: …]"), os recorrentes e os da dona.
  let autoBusy = false;
  let boardWriteMissing = false;
  async function autoDone() {
    if (window.CENTRAL_PHONE || autoBusy || boardWriteMissing || !config.autoDone || Link.status() !== 'on' || !liveBoards) return;
    autoBusy = true;
    try {
      const pending = config.pendingReplies || {};
      const moved = [];
      for (const o of liveBoards.offices || []) {
        for (const c of o.cards || []) {
          if (c.run !== 'review' || c.recurring || c.column === 'me' || c.column === 'done' || c.readOnly) continue;
          if (/^\s*\[espera/i.test(c.title || '') || pending[c.id]) continue;
          if (c.runAt && Date.now() - new Date(c.runAt).getTime() < 60000) continue;
          const r = await Link.api('/api/boards/move', { cwd: o.cwd, id: c.id, column: 'done' });
          if (r.error === 'notFound') {
            boardWriteMissing = true; // Mini Office antigo: sem mover cards pela conexão
            break;
          }
          if (!r.error) moved.push(c.title);
        }
      }
      if (moved.length) {
        const log = [{ at: new Date().toISOString(), n: moved.length, titles: moved.slice(0, 5) }, ...(config.autoDoneLog || [])].slice(0, 20);
        config = await window.central.setConfig({ autoDoneLog: log });
        setTimeout(refreshLive, 500);
      }
    } finally {
      autoBusy = false;
    }
  }

  let tokensBusy = false;
  async function refreshTokens(force = false) {
    if (tokensBusy || Link.status() !== 'on' || (!force && Date.now() - tokens.at < 5 * MIN)) return;
    tokensBusy = true;
    try {
      for (const a of officeAgents()) {
        const r = await Link.api(`/api/agents/${a.id}`);
        if (r.error || !r.usage) continue;
        tokens.today.set(a.id, r.usage.today?.tokens || 0);
        tokens.week.set(a.id, r.usage.week?.tokens || 0);
      }
      tokens.at = Date.now();
    } finally {
      tokensBusy = false;
    }
    render();
  }

  // ---------- Reserva quando o limite acaba ----------
  const NAMES = { claude: 'Claude', codex: 'Codex', custom: 'IA gratuita' };
  let paths = null;
  const q = (p) => `'${String(p).replace(/'/g, "'\\''")}'`;
  const launcherCommand = () => (paths ? `${paths.node} ${q(paths.launcher)} --persona {persona_file} -m {model}` : '');
  const fbCfg = () => {
    const cfg = { ...Fallback.DEFAULTS, ...(config.fallback || {}) };
    if (!cfg.freeCommand) cfg.freeCommand = launcherCommand();
    if (!Array.isArray(cfg.freeModels) || !cfg.freeModels.length) cfg.freeModels = Fallback.DEFAULTS.freeModels;
    return cfg;
  };
  let fbBusy = false;
  const fbLastTry = new Map();
  const quotaHit = new Set();
  let quotaAt = 0;

  // Quem está na IA gratuita: a tela mostra limite do modelo? (uma olhada por minuto)
  async function checkFreeQuota() {
    if (Date.now() - quotaAt < MIN) return;
    quotaAt = Date.now();
    quotaHit.clear();
    for (const [id, s] of Object.entries(config.fallbackState || {})) {
      if (s.on !== 'custom') continue;
      const r = await Link.api(`/api/agents/${id}`);
      if (!r.error && r.agent?.running && Fallback.quotaOnScreen(r.screen)) quotaHit.add(id);
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function setTool(id, fields) {
    const profile = await Link.api(`/api/agents/${id}/profile`);
    if (profile.error || !profile.name) return { error: profile.error || 'failed' };
    // O Mini Office troca o perfil inteiro: manda tudo o que já estava, só com a ferramenta nova.
    const body = { name: profile.name, profession: profile.profession || '', instructions: profile.instructions || '', appearance: profile.appearance || undefined, provider: profile.provider, model: profile.model || '', effort: profile.effort || '', command: profile.command || '', ...fields };
    return Link.api(`/api/agents/${id}/profile`, body);
  }

  // Antes de trocar: o card que ficou no meio e se a tela mostrava o aviso de limite.
  async function snapshot(id) {
    const r = await Link.api(`/api/agents/${id}`);
    const card = officeCards().find((c) => c.column === id && c.run && ['running', 'waiting', 'stopped', 'queued'].includes(c.run.state));
    return { tasks: (r.tasks || []).map((t) => t.text), limitOnScreen: !r.error && Fallback.quotaOnScreen(r.screen), cardId: card?.id || null };
  }

  // Depois de trocar: continua o que estava no meio, sem a pessoa precisar fazer nada.
  async function resume(m, snap) {
    await sleep(9000); // o Mini Office reinicia a sessão com a ferramenta nova
    if (snap.cardId) return Link.api('/api/boards/start', { cwd: officeCwd, id: snap.cardId });
    if (snap.limitOnScreen && m.to !== 'restore') {
      return Link.api(`/api/agents/${m.id}/message`, { text: 'Continue exatamente de onde parou: o limite da IA anterior acabou no meio do trabalho. O que você estava fazendo está em "Onde você parou" nas suas instruções.' });
    }
    return null;
  }

  // Na volta para o Claude/Codex: conta o que aconteceu na reserva (a conversa paga não viu).
  async function recap(m, s) {
    const r = await Link.api(`/api/agents/${m.id}`);
    const before = new Set(s.tasksAtSwitch || []);
    const during = (r.tasks || []).map((t) => t.text).filter((t) => !before.has(t));
    if (!during.length) return;
    await sleep(9000);
    const list = during.slice(0, 8).map((t) => `- ${t.slice(0, 300)}`).join('\n');
    await Link.api(`/api/agents/${m.id}/message`, {
      text: `[Central] Você voltou para o ${NAMES[m.fields.provider]}. Enquanto o limite estava esgotado, você trabalhou em outra IA (reserva) e recebeu estes pedidos:\n${list}\nConfira o estado atual (quadro, git status, arquivos) antes de seguir. Se não houver nada pendente, responda só "ok".`,
    });
  }

  async function runFallback() {
    if (window.CENTRAL_PHONE || fbBusy || !fbCfg().enabled || Link.status() !== 'on' || !result) return; // quem troca é a Central do PC
    fbBusy = true;
    const log = [...(config.fallbackLog || [])];
    const done = [];
    const after = [];
    try {
      await checkFreeQuota();
      const byId = new Map((files?.agents || []).map((a) => [a.id, a]));
      const agents = result.team.map((a) => ({ ...a, status: a.status === 'calling' && a.attention === 'reply' ? 'idle' : a.status, effort: byId.get(a.id)?.effort || '', command: byId.get(a.id)?.command || '', provider: liveAgent(a.id)?.provider || a.provider, model: liveAgent(a.id)?.model ?? a.model }));
      const state = { ...(config.fallbackState || {}) };
      const moves = Fallback.decide({ agents, accounts: files.usage, state, config: fbCfg(), quotaHit, reserve: files.ias?.reserve || {}, coordinatorId: coordinator()?.id || null }).filter((m) => Date.now() - (fbLastTry.get(m.id) || 0) > 2 * MIN);
      if (!moves.length) return;
      for (const m of moves) {
        fbLastTry.set(m.id, Date.now());
        const snap = await snapshot(m.id);
        const r = await setTool(m.id, m.fields);
        if (r.error) {
          log.unshift({ at: new Date().toISOString(), id: m.id, name: m.name, to: m.to, error: r.error });
          continue;
        }
        const prev = state[m.id];
        if (m.to === 'restore') {
          delete state[m.id];
          after.push(() => recap(m, prev || {}));
        } else {
          state[m.id] = { original: prev?.original || m.original, on: m.fields.provider, model: m.fields.model, at: new Date().toISOString(), tasksAtSwitch: prev?.tasksAtSwitch || snap.tasks };
          after.push(() => resume(m, snap));
        }
        quotaHit.delete(m.id);
        const why = { claudeOut: 'limite do Claude acabou', codexOut: 'limite do Codex acabou', freeOut: 'o modelo grátis bateu limite', claudeFull: 'o Claude emprestado chegou no limite reservado para os desenvolvedores' }[m.reason] || '';
        const text =
          m.to === 'restore'
            ? `${m.name} voltou para o ${NAMES[m.fields.provider] || m.fields.provider}${why ? ` (${why})` : ''}`
            : m.to === 'nextFree'
              ? `${m.name} trocou para ${m.fields.model} (${why})`
              : `${m.name} foi para ${m.to === 'custom' ? `IA gratuita (${m.fields.model})` : NAMES[m.to]} (${why})`;
        log.unshift({ at: new Date().toISOString(), id: m.id, name: m.name, to: m.to, text });
        done.push(text);
      }
      config = await window.central.setConfig({ fallbackState: state, fallbackLog: log.slice(0, 40) });
    } finally {
      fbBusy = false;
    }
    if (done.length) {
      toast(done.join(' · '));
      if (config.notify !== false) window.central.notify('Reserva de IA', done.join('\n'));
      phonePush('Reserva de IA', done.join('\n'), 'reserva');
      refreshLive();
      for (const fn of after) fn().catch(() => {});
    }
  }

  // ---------- Alertas (notificação do sistema) ----------
  function alertIfNeeded() {
    if (!result || (config.notify === false && config.phonePush === false)) return;
    const now = Date.now();
    const items = [];
    // Tudo do Atenção agora que não é aviso baixo, mais os cards do lançamento parados (um aviso por item novo).
    for (const a of attentionItems()) if (a.level !== 'low') items.push({ key: `att:${a.sig || a.key}`, text: a.text });
    for (const r of result.risks) if (r.level === 'high') items.push({ key: `risk:${r.key}:${JSON.stringify(r.vars)}`, text: riskText(r).title, daily: true });
    for (const g of result.goals) if (!g.ok) items.push({ key: `goal:${g.key}`, text: `Meta fora: ${GOALS[g.key].label} (${fmtGoal(g, g.value)} · meta ${fmtGoal(g, g.target)})`, daily: true });
    const active = new Set(items.map((i) => i.key));
    for (const key of [...notified.keys()]) if (!active.has(key) && !key.startsWith('goal:') && !key.startsWith('risk:')) notified.delete(key);
    const fresh = items.filter((i) => {
      const at = notified.get(i.key);
      if (at && (!i.daily || now - at < DAY)) return false;
      notified.set(i.key, now);
      return true;
    });
    if (!fresh.length) return;
    const title = fresh.length === 1 ? 'Central dos Agentes' : `Central dos Agentes · ${fresh.length} alertas`;
    const body = fresh.map((i) => i.text).slice(0, 4).join('\n');
    phonePush(title, body);
    // Janela atrás de outras também conta (antes só avisava com a Central minimizada).
    if ((!document.hidden && document.hasFocus()) || config.notify === false) return paintBadge();
    window.central.notify(title, body);
  }
  // Notificações: PC e celular ligam e desligam cada um por si (os dois, só um ou nenhum).
  // PC: notificação do sistema (config.notify). Celular: Web Push que o PC manda (config.phonePush)
  // para os celulares inscritos; no celular, ligar também inscreve este aparelho.
  function notifyBox() {
    const box = section('🔔 Notificações');
    const pcOn = config.notify !== false;
    const phoneOn = config.phonePush !== false;
    const setCfg = async (patch) => {
      config = await window.central.setConfig(patch);
      render();
    };
    const pcLine = h('div', { class: 'notif-line' },
      h('span', {}, '💻 No PC'),
      h('span', { class: `run ${pcOn ? 'r-review' : 'r-stopped'}` }, pcOn ? 'ligadas' : 'desligadas'),
      btn(pcOn ? 'Desligar' : 'Ligar', () => setCfg({ notify: !pcOn }), 'small'));
    const phoneState = h('span', { class: 'hint' }, '');
    const phoneLine = h('div', { class: 'notif-line' },
      h('span', {}, '📱 No celular'),
      h('span', { class: `run ${phoneOn ? 'r-review' : 'r-stopped'}` }, phoneOn ? 'ligadas' : 'desligadas'),
      btn(phoneOn ? 'Desligar' : 'Ligar', async () => {
        if (!phoneOn && window.central.pushEnable) {
          const r = await window.central.pushEnable().catch((e) => ({ error: e.message }));
          if (r.error) return toast(r.error === 'denied' ? 'O celular não deu permissão para notificar. Libere nas configurações do Android → Chrome → Notificações.' : `Não deu para ligar neste celular (${r.error}).`, true);
        }
        await setCfg({ phonePush: !phoneOn });
      }, 'small'),
      phoneState);
    box.append(pcLine, phoneLine, h('p', { class: 'hint' }, 'Avisam quando alguém espera você, um risco alto aparece, a reserva muda ou a coordenação não resolve a tempo. O do celular chega mesmo com a Central do celular fechada (o PC precisa estar com a Central aberta).'));
    const extra = h('div', { class: 'row-actions' });
    box.append(extra);
    if ((config.pushLog || []).length)
      box.append(h('details', { class: 'table-view' }, h('summary', {}, 'Últimos avisos mandados ao celular'), h('ul', { class: 'mini-cards' }, ...config.pushLog.map((x) => h('li', {}, h('span', { class: 'card-title' }, x.title), h('span', { class: 'hint' }, `${new Date(x.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · ${x.error ? `erro: ${x.error}` : x.sent ? `entregue ao serviço (${x.sent})` : 'nenhum celular inscrito'}`))))));
    (async () => {
      if (window.CENTRAL_PHONE && window.central.pushState) {
        const st = await window.central.pushState().catch(() => ({ state: 'unsupported' }));
        if (st.state === 'denied') phoneState.textContent = 'Este celular bloqueou as notificações: libere em Configurações → Apps → Chrome → Notificações.';
        else if (st.state === 'unsupported') phoneState.textContent = 'Este navegador não recebe notificações (no iPhone, abra pela tela de início).';
        else if (st.state === 'off' && phoneOn) {
          phoneState.textContent = 'Este celular ainda não está inscrito.';
          extra.append(btn('Inscrever este celular', async () => {
            const r = await window.central.pushEnable().catch((e) => ({ error: e.message }));
            toast(r.error ? `Não deu (${r.error}).` : 'Inscrito.', !!r.error);
            render();
          }, 'small primary'));
        } else if (st.state === 'on') phoneState.textContent = 'Este celular está inscrito.';
      } else if (window.central.push) {
        const k = await window.central.push({ op: 'key' }).catch(() => ({}));
        phoneState.textContent = k.count ? `${k.count} celular(es) inscrito(s).` : 'Nenhum celular inscrito: abra a Central no celular e ligue lá.';
      }
      if (phoneOn && (window.central.pushTest || window.central.push))
        extra.append(btn('Mandar um teste para o celular', async () => {
          const r = window.central.pushTest ? await window.central.pushTest() : await window.central.push({ op: 'send', title: 'Central dos Agentes', body: 'Teste: as notificações da Central chegam neste celular. 🎉', tag: 'teste' });
          toast(r?.sent ? 'Teste enviado: deve chegar em segundos.' : 'Nenhum celular recebeu. Inscreva o celular pela Central do celular.', !r?.sent);
        }, 'small'));
    })();
    return box;
  }

  // Celular: o PC manda o aviso por Web Push (chega mesmo com a Central do celular fechada).
  function phonePush(title, body, tag) {
    if (window.CENTRAL_PHONE || !window.central.push || config.phonePush === false) return;
    // Registro dos envios (aparece em Notificações): sem ele não dá para saber se o PC mandou.
    window.central.push({ op: 'send', title, body, tag }).then(async (r) => {
      const entry = { at: new Date().toISOString(), title: String(body || title).split('\n')[0].slice(0, 90), sent: r?.sent ?? 0, error: r?.error || null };
      config = await window.central.setConfig({ pushLog: [entry, ...(config.pushLog || [])].slice(0, 8) });
    }).catch(() => {});
  }
  function paintBadge() {
    const n = result ? result.attention.filter((a) => a.level === 'high').length : 0;
    document.title = n ? `(${n}) Central dos Agentes` : 'Central dos Agentes';
  }

  // ---------- Textos ----------
  const STATUS = { working: 'trabalhando', idle: 'livre', calling: 'esperando resposta', away: 'fora', unknown: '—' };
  // Quem só parou ou respondeu não espera a dona: a Central entrega o próximo card, manda continuar ou passa para a coordenação.
  const statusText = (r) => (r.status === 'calling' && (r.attention === 'reply' || !r.rawAttention) ? 'parou · a Central cuida' : STATUS[r.status]);

  // "Atenção agora" em texto, com a dica do que fazer: para a coordenadora (attention_now e cobrança).
  const ATT_HINT = {
    approval: 'responda com answer_permission',
    question: 'decida pelas regras e responda com send_task',
    reply: 'leia a resposta e passe o próximo passo',
    stuck: 'veja a tela; reenvie ou reinicie a sessão',
    prFailing: 'mande corrigir o CI',
    cardStopped: 'reenvie o card ou mova com o motivo',
    cardReview: 'confira, commit, push e mova para Done',
    cardLong: 'pergunte o que falta ou divida o card',
    idleWithCards: 'entregue o próximo card da coluna',
    awayWithCards: 'ligue o agente ou passe os cards para outro',
    mine: 'resolva o que der sem a dona; peça só aprovação',
    oldTodo: 'distribua ou feche os cards antigos de A fazer',
  };
  const ACK_TTL = 12 * 3600000;
  const attSig = (a) => [a.key, a.agentId || '', a.cardId || '', a.vars?.n ?? a.url ?? ''].join('|');
  async function ackAttention(a) {
    if (a.key === 'reply' && a.agentId) await Link.api(`/api/agents/${a.agentId}/keys`, { key: 'esc' }); // tira a marca no Mini Office
    const acks = Object.fromEntries(Object.entries(config.attentionAck || {}).filter(([, at]) => Date.now() - at < ACK_TTL));
    acks[a.sig || attSig(a)] = Date.now();
    config = await window.central.setConfig({ attentionAck: acks });
    render();
    return { ok: true };
  }
  function attentionItems() {
    const base = (result?.attention || []).map((a) => ({ key: a.key, level: a.level, text: attentionText(a), agentId: a.agentId || null, cardId: a.cardId || null, hint: a.key === 'approval' && !coordTools() ? 'só a dona aprova' : ATT_HINT[a.key] || '', sig: attSig(a) }));
    const acks = config.attentionAck || {};
    // Cards do lançamento que não estão andando vêm antes de tudo (o mesmo card sai da lista comum).
    const names = new Map(officeAgents().map((a) => [a.id, a.name]));
    const launch = officeCards()
      .filter((c) => c.column !== 'done' && LAUNCH.test(c.title || '') && c.run?.state !== 'running' && !/^\s*\[(espera|pausad|aguard|bloquead)/i.test(c.title || ''))
      .map((c) => {
        const [st] = launchState(c);
        const who = names.get(c.column) || (c.column === 'todo' ? 'sem dono' : c.column === 'me' ? 'com a dona' : '');
        const hint = c.run?.state === 'review' ? 'confira, commit, push e Done' : c.column === 'todo' ? 'dê um dono agora' : c.column === 'me' ? 'resolva o que der sem a dona; peça só aprovação' : 'reenvie e acompanhe até terminar';
        return { key: 'launch', level: 'high', text: `🚀 Lançamento: ${c.title.replace(/^\[[^\]]*\]\s*/, '').slice(0, 110)} (${who}; ${st})`, agentId: names.has(c.column) ? c.column : null, cardId: c.id, hint, sig: `launch|${c.id}|${st}` };
      })
      .filter((x) => !(Date.now() - (acks[x.sig] || 0) < ACK_TTL));
    const ids = new Set(launch.map((x) => x.cardId));
    return [...launch, ...base.filter((x) => !x.cardId || !ids.has(x.cardId))];
  }
  function attentionText(a) {
    const v = a.vars || {};
    switch (a.key) {
      case 'approval':
        return `${v.name} pede sua aprovação`;
      case 'question':
        return `${v.name} fez uma pergunta e está esperando`;
      case 'reply':
        return `${v.name} terminou e respondeu: a Central passa o próximo passo`;
      case 'stuck':
        return `${v.name} parece travado`;
      case 'prFailing':
        return `PR #${v.n} com CI falhando: ${v.title}`;
      case 'cardStopped':
        return `Card de ${v.name} parou antes de terminar: ${v.title}`;
      case 'cardReview':
        return `${v.name} terminou e espera revisão ${ago(v.ago)}: ${v.title}`;
      case 'cardLong':
        return `${v.name} está no mesmo card ${ago(v.ago)}: ${v.title}`;
      case 'idleWithCards':
        return `${v.name} está livre com ${v.n} card(s) na coluna`;
      case 'awayWithCards':
        return `${v.name} está fora com ${v.n} card(s) na coluna`;
      case 'mine':
        return `${v.n} card(s) atribuídos a você no quadro`;
      case 'oldTodo':
        return `${v.n} card(s) em "A fazer" há mais de ${v.days} dias, sem dono`;
      default:
        return a.key;
    }
  }

  function riskText(r) {
    const v = r.vars || {};
    const win = { fiveHour: 'janela de 5 h', sevenDay: 'janela de 7 dias' };
    switch (r.key) {
      case 'usage':
        return { title: `Conta ${v.account}: ${v.percent}% da ${win[v.window] || v.window} usados`, why: v.resetsAt ? `Reinicia ${new Date(v.resetsAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}. Se acabar, os agentes dessa conta param.` : 'Se acabar, os agentes dessa conta param.', fix: 'Priorize os cards mais importantes, passe tarefas simples para modelos menores ou distribua entre contas.' };
      case 'backlog':
        return { title: `A fila está crescendo: ${v.created} cards criados e ${v.done} concluídos em 7 dias`, why: 'Entra mais trabalho do que sai. Os cards antigos ficam esquecidos.', fix: 'Peça à coordenação para segurar cards novos até a fila baixar, ou junte cards parecidos.' };
      case 'throughputDrop':
        return { title: `Entregas caíram: ${v.now} no período contra ${v.prev} no anterior`, why: 'Pode ser limite da conta, agentes parados esperando você ou cards maiores.', fix: 'Confira "Atenção agora" e quem está fora com cards na coluna.' };
      case 'leadRise':
        return { title: `Os cards estão levando mais tempo: ${dur(v.now)} contra ${dur(v.prev)}`, why: 'Tempo do card ser criado até ser concluído (mediana).', fix: 'Cards grandes demais ou esperando revisão. Quebre os grandes e revise em lote.' };
      case 'bottleneck':
        return { title: `Gargalo em ${v.name}: ${v.n} cards abertos (${v.share}% do que está com agentes)`, why: 'Uma pessoa segura boa parte do trabalho; o resto do time espera.', fix: `Reatribua parte dos cards de ${v.name} na aba Quadro.` };
      case 'busFactor':
        return { title: `${v.name} fez ${v.share}% das entregas do período`, why: 'Muita dependência de um agente só. Se ele parar (limite, erro), tudo para.', fix: 'Distribua tipos de tarefa para outros agentes com a mesma habilidade.' };
      case 'coordinator':
        return { title: `${v.share}% dos cards dos últimos 30 dias vieram de ${v.name}`, why: 'A coordenação é um ponto único: se ela travar ou errar o escopo, o time inteiro sente.', fix: 'Deixe que agentes criem cards de acompanhamento direto, ou tenha uma segunda pessoa revisando prioridades.' };
      case 'staleTodo':
        return { title: `${v.n} card(s) parados em "A fazer" há mais de ${v.days} dias`, why: 'Card velho perde contexto e muitas vezes já nem vale mais.', fix: 'Revise e apague o que não serve, atribua o resto.' };
      case 'stoppedRuns':
        return { title: `${v.n} cards pararam antes de terminar`, why: 'A sessão do agente acabou no meio (limite, erro ou encerramento).', fix: 'Entregue de novo na aba Quadro ou na lista de atenção.' };
      default:
        return { title: r.key, why: '', fix: '' };
    }
  }

  function insightText(i) {
    const v = i.vars || {};
    switch (i.key) {
      case 'idleTeam':
        return { title: `${v.n} agente(s) sem entregas há ${v.days} dias: ${v.names}`, fix: 'Dê uma função clara a eles ou tire-os do escritório. Menos gente parada deixa a coordenação mais simples.' };
      case 'tokenHeavy':
        return { title: `${v.name} gasta ${tok(v.tokens)} tokens por card, ${v.factor}x a mediana do time`, fix: 'Revise as instruções (contexto demais?), use um modelo menor para tarefas simples ou quebre os cards.' };
      case 'slowLead':
        return (v.people || []).length > 1
          ? { title: `Cards demoram mais com ${v.people.map((p) => `${p.name} (${dur(p.lead)})`).join(', ')}; mediana do time: ${dur(v.team)}`, fix: 'Veja se esses cards são maiores ou se esperam revisão ou outra pessoa. Quebre em partes menores.' }
          : { title: `Cards de ${v.name} levam ${dur(v.lead)} (time: ${dur(v.team)})`, fix: 'Veja se os cards são maiores ou se esperam revisão ou outra pessoa. Quebre em partes menores.' };
      case 'imbalance':
        return { title: `${v.name} concluiu ${v.n} cards; a mediana do time é ${v.median}`, fix: 'Carga desigual. Passe parte do tipo de tarefa dele para quem tem menos.' };
      case 'rework':
        return { title: `${v.share}% dos cards concluídos em 30 dias (${v.n}) parecem retrabalho ("correção", "refazer", "fix"...)`, fix: 'Coloque critérios de aceite e escopo no card antes de começar. Uma revisão curta antes de entregar evita a volta.' };
      case 'reviewPile':
        return { title: `${v.n} cards terminados esperando sua revisão`, fix: 'Reserve um horário fixo para revisar em lote, ou delegue a revisão a um agente revisor.' };
      case 'approvals':
        return { title: `${v.n} agentes parados esperando aprovação ao mesmo tempo`, fix: 'Libere comandos seguros e frequentes nas permissões do agente para ele não precisar pedir sempre.' };
      case 'peak':
        return { title: `${v.share}% das entregas saem entre ${v.from}h e ${v.to}h`, fix: 'Concentre suas revisões e aprovações nesse horário.' };
      case 'tinyCards':
        return { title: `${v.share}% dos cards ficam prontos em menos de 10 min`, fix: 'Muitos cards pequenos aumentam o trabalho de coordenação. Agrupe tarefas pequenas parecidas.' };
      case 'allGood':
        return { title: 'Nenhum padrão preocupante nos dados do período.', fix: 'Continue acompanhando: as sugestões aparecem quando os números mudam.' };
      default:
        return { title: i.key, fix: '' };
    }
  }

  function gapText(g) {
    const v = g.vars || {};
    switch (g.key) {
      case 'noRole':
        return { title: `${v.n} de ${v.total} agentes sem cargo definido: ${v.names}`, fix: 'Defina o cargo no Mini Office (editar agente). Ajuda você e a coordenação a saber quem faz o quê.' };
      case 'noClock':
        return { title: `Horas trabalhadas não registradas para ${v.n} de ${v.total} agentes que entregaram nesta semana: ${v.names}`, fix: 'O relógio de ponto do Mini Office só conta com a janela aberta. As horas desses agentes ficam subestimadas.' };
      case 'noAuthor':
        return { title: `${v.n} cards concluídos em 30 dias sem saber quem concluiu`, fix: 'Cards movidos à mão para Concluído não contam para ninguém. Peça aos agentes para concluir pelo próprio fluxo.' };
      case 'noDetails':
        return { title: `${v.n} cards com agentes sem detalhes`, fix: 'Card só com título vira adivinhação. Escreva o objetivo e o que é "pronto".' };
      case 'offline':
        return { title: 'Sem conexão ao vivo com o Mini Office', fix: 'Sem ela não há status ao vivo, tokens nem controles. Abra o Mini Office e ligue Ajustes → Celular.' };
      case 'noGoals':
        return { title: 'Nenhuma meta definida', fix: 'Defina metas na aba "Metas e alertas" para o painel avisar quando algo sair do esperado.' };
      default:
        return { title: g.key, fix: '' };
    }
  }

  const GOALS = {
    minDonePerDay: { label: 'Cards concluídos por dia (média de 7 dias), no mínimo', unit: 'cards', fmt: 'n', step: '0.5' },
    maxTodo: { label: 'Cards em "A fazer", no máximo', unit: 'cards', fmt: 'n', step: '1' },
    maxLeadHours: { label: 'Tempo de um card até concluir (mediana de 7 dias), no máximo', unit: 'horas', fmt: 'ms', step: '0.5' },
    maxWaitMin: { label: 'Tempo de um agente esperando você, no máximo', unit: 'min', fmt: 'ms', step: '1' },
    maxTokensDay: { label: 'Tokens do time no dia, no máximo', unit: 'tokens', fmt: 'tokens', step: '100000' },
    maxUsage: { label: 'Uso da conta (janela de 5 h ou 7 dias), no máximo', unit: '%', fmt: 'pct', step: '5' },
    maxIdleWithCards: { label: 'Agentes livres ou fora com cards na coluna, no máximo', unit: 'agentes', fmt: 'n', step: '1' },
  };
  function fmtGoal(g, v) {
    if (g.fmt === 'ms') return dur(v);
    if (g.fmt === 'tokens') return tok(v);
    if (g.fmt === 'pct') return `${v}%`;
    return num(v, 1);
  }

  // ---------- Render ----------
  let lastViewHtml = '';
  function render() {
    compute();
    paintTop();
    const view = $('#view');
    const scroll = view.scrollTop;
    const focused = document.activeElement;
    if (focused && view.contains(focused) && focused.matches('input, textarea, select')) {
      paintLiveBits();
      return; // não apaga o que você está digitando
    }
    // Monta fora da tela e só troca se mudou: redesenhar igual a cada leitura fazia a tela pular (Metas).
    const next = document.createElement('div');
    if (!files) next.append(h('p', { class: 'empty' }, 'Lendo os dados do Mini Office…'));
    else if (!files.exists) next.append(noData());
    else if (!officeCwd) next.append(h('p', { class: 'empty' }, window.CENTRAL_PHONE ? 'Conectando ao seu PC… (a Central precisa estar aberta lá)' : 'Nenhum escritório no Mini Office ainda.'));
    else ({ overview, agents: agentsView, board, deliveries: deliveriesView, improve, goals: goalsView })[tab]?.(next);
    const html = `${tab}|${next.innerHTML}`;
    if (html !== lastViewHtml || !view.childElementCount) {
      lastViewHtml = html;
      // Guarda o que estava aberto (detalhes) para nada fechar na troca.
      const opened = new Set([...view.querySelectorAll('details[open] > summary')].map((x) => x.textContent));
      view.replaceChildren(...next.childNodes);
      for (const d of view.querySelectorAll('details')) if (opened.has(d.querySelector(':scope > summary')?.textContent)) d.open = true;
      view.scrollTop = scroll;
    }
    if (drawerId) paintDrawer();
  }

  function paintLiveBits() {
    paintBadge();
  }

  function noData() {
    return h(
      'div',
      { class: 'empty' },
      h('p', {}, `Não achei os dados do Mini Office em ${files.dir}.`),
      h('p', { class: 'hint' }, 'Abra o Mini Office pelo menos uma vez, ou escolha a pasta "data" dele em Metas e alertas → Pasta de dados.'),
    );
  }

  function paintTop() {
    const sel = $('#office');
    const list = offices();
    sel.replaceChildren(...list.map((o) => h('option', { value: o.cwd, selected: o.cwd === officeCwd }, o.name)));
    sel.hidden = list.length < 2;
    for (const b of document.querySelectorAll('.period button')) b.setAttribute('aria-pressed', String(Number(b.dataset.days) === days));
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    const office = list.find((o) => o.cwd === officeCwd);
    $('#sub').textContent = office ? `${office.name} · ${officeAgents().length} agentes · dados de ${new Date(files.readAt).toLocaleTimeString('pt-BR', { timeStyle: 'short' })}` : '';
    const s = Link.status();
    const pill = $('#link');
    const texts = window.CENTRAL_PHONE ? {
      on: ['on', '● Ao vivo pelo seu PC'],
      connecting: ['wait', '● Conectando ao seu PC…'],
      denied: ['off', '● Código trocado: escaneie o QR de novo'],
      off: ['off', '● Só leitura: a Central do PC está sem conexão ao vivo'],
    } : {
      on: ['on', '● Ao vivo: controles ligados'],
      connecting: ['wait', '● Conectando ao Mini Office…'],
      denied: ['off', '● Código do celular trocado: reabra a Central'],
      off: ['off', files?.remoteEnabled === false ? '● Só leitura: ligue Ajustes → Celular no Mini Office' : '● Só leitura'],
    };
    let [cls, text] = texts[s] || texts.off;
    if (s === 'on' && !liveFresh()) [cls, text] = ['wait', live ? `● Sem resposta do Mini Office ${ago(Date.now() - liveAt)}: situação dos agentes oculta` : '● Lendo a situação dos agentes…'];
    pill.className = `link-pill ${cls}`;
    pill.textContent = text;
    paintBadge();
  }

  function section(title, extra, cls = '') {
    return h('section', { class: `card ${cls}` }, h('div', { class: 'card-head' }, h('h2', {}, title), extra || null));
  }

  function tile(label, value, sub, tone = '', onclick) {
    return h(onclick ? 'button' : 'div', { class: `tile ${tone}`, type: onclick ? 'button' : null, onclick }, h('span', { class: 'tile-label' }, label), h('span', { class: 'tile-value' }, value), sub ? h('span', { class: 'tile-sub' }, sub) : null);
  }

  function delta(now, prev, lowerIsBetter = false) {
    if (prev === null || prev === undefined || now === null || now === undefined || !prev) return '';
    const p = Math.round(((now - prev) / prev) * 100);
    if (!p) return 'igual ao período anterior';
    const good = lowerIsBetter ? p < 0 : p > 0;
    return h('span', { class: good ? 'up' : 'down' }, `${p > 0 ? '▲' : '▼'} ${Math.abs(p)}% vs período anterior`);
  }

  const periodName = () => (days === 1 ? 'hoje' : `${days} dias`);

  // Números grandes do começo do painel: cards parados com agentes e PRs abertos.
  const big = (el) => (el.classList.add('big'), el);
  function bigTiles() {
    const ids = new Set(officeAgents().map((a) => a.id));
    const open = officeCards().filter((c) => ids.has(c.column) && c.run?.state !== 'running');
    const stopped = open.filter((c) => c.run?.state === 'stopped').length;
    const review = open.filter((c) => c.run?.state === 'review').length;
    const waiting = open.length - stopped - review;
    if (window.central.deliveries) loadDeliveries();
    const pulls = dlv.data?.pulls;
    const oldest = (pulls || []).reduce((m, p) => Math.min(m, new Date(p.at).getTime() || m), Date.now());
    const drafts = (pulls || []).filter((p) => p.draft).length;
    return [
      big(tile('Cards parados', String(open.length), `${stopped} pararam no meio · ${review} prontos sem Done · ${waiting} sem começar`, open.length ? 'warn' : 'ok', () => switchTab('board'))),
      big(tile('PRs abertos', pulls ? String(pulls.length) : '—', pulls ? (pulls.length ? `${drafts ? `${drafts} rascunho(s) · ` : ''}o mais antigo ${ago(Date.now() - oldest)}` : 'nenhum aberto') : 'lendo o GitHub…', pulls?.length ? 'warn' : 'ok', () => switchTab('deliveries'))),
    ];
  }

  function overview(view) {
    const k = result.kpis;
    const tiles = h(
      'div',
      { class: 'tiles' },
      ...bigTiles(),
      tile('Esperando você', String(k.waiting), k.waiting ? 'aprovações e perguntas' : 'ninguém parado por você', k.waiting ? 'warn' : 'ok', () => switchTab('agents')),
      tile('Agentes trabalhando', `${k.working}/${k.team}`, `${k.running} no escritório`, '', () => switchTab('agents')),
      tile(`Concluídos (${periodName()})`, num(k.done), delta(k.done, k.donePrev)),
      tile('Por dia', num(k.perDay, 1), `${k.created} cards criados no período`),
      tile('Tempo até concluir', dur(k.leadMs), delta(k.leadMs, k.leadPrevMs, true) || 'mediana, da criação à conclusão'),
      tile('Abertos', num(k.open), `${k.todo} em A fazer · ${k.inAgents} com agentes${k.mine ? ` · ${k.mine} com você` : ''}`, '', () => switchTab('board')),
      tile('Horas trabalhadas', dur(k.workedMs), `no período · relógio do Mini Office`),
      tile('Tokens hoje', Link.status() === 'on' ? tok(k.tokensToday) : '—', k.tokensPerCard ? `${tok(k.tokensPerCard)} por card (7 dias)` : 'precisa da conexão ao vivo'),
    );
    view.append(tiles);

    const grid = h('div', { class: 'grid' });
    const left = h('div', { class: 'col' });
    const right = h('div', { class: 'col' });
    left.append(...[launchBox()].filter(Boolean), attentionBox(), chartBox());
    right.append(iasBox(), ...[prBox()].filter(Boolean), goalsSummary(), risksBox(4), teamMini());
    grid.append(left, right);
    view.append(grid);
  }

  // Agente cuja ferramenta (Claude ou Codex) está no modo reserva: qual IA está respondendo por ele.
  function reserveChip(r) {
    const fb = config.fallbackState?.[r.id];
    if (fb) return h('div', { class: 'run r-waiting' }, `🔁 reserva da Central: ${NAMES[fb.on] || fb.on}`);
    const res = files?.ias?.reserve?.[r.provider];
    if (!res?.on) return null;
    const q = Ias.build({ usage: files.usage || {}, ias: files.ias || {} }).queue;
    return h('div', { class: 'run r-waiting', title: 'O limite acabou; o OmniRoute responde no lugar, pela fila do painel IAs.' }, `🔁 reserva: ${q?.current?.label || 'OmniRoute'}`);
  }

  // IAs: uso do Claude e do Codex, quando o limite volta, a reserva e qual IA da fila responde agora.
  function iasBox() {
    const v = Ias.build({ usage: files.usage || {}, ias: files.ias || {}, now: Date.now() });
    const when = (t) => {
      if (!t) return '';
      const d = new Date(t);
      const same = d.toDateString() === new Date().toDateString();
      return same ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    };
    const q = v.queue;
    const box = section('🧠 IAs', h('span', { class: `count${v.anyReserve ? ' warn' : ''}` }, v.anyReserve ? `🔁 reserva${q?.current ? `: ${q.current.label}` : ''}` : 'normal'), 'ias-box');
    for (const t of v.tools) {
      const line = h('div', { class: 'ia-line' }, h('b', {}, t.name), t.plan ? h('span', { class: 'hint' }, t.plan) : null, h('span', { class: `run ${t.reserve ? 'r-waiting' : t.status === 'ok' ? 'r-review' : 'r-stopped'}` }, t.reserve ? '🔁 na reserva' : t.status === 'ok' ? '✔️ no plano' : t.status === 'loggedOut' ? 'sem leitura' : '—'));
      const bars = h('div', { class: 'ia-bars' }, ...t.windows.map((w) => h('span', { class: 'ia-win', title: w.resetsAt ? `zera ${when(w.resetsAt)}` : '' }, `${w.name}: `, h('span', { class: 'share-bar' }, h('i', { style: `width:${Math.min(100, w.percent)}%` })), ` ${w.percent}%`, w.resetsAt ? h('span', { class: 'hint' }, ` · zera ${when(w.resetsAt)}`) : null)));
      box.append(...[line, t.windows.length ? bars : null, t.back || t.note ? h('p', { class: 'hint' }, [t.note, t.back ? `limite volta ${when(t.back)}` : ''].filter(Boolean).join(' · ')) : null].filter(Boolean));
    }
    if (q) {
      box.append(h('h3', {}, `Fila da reserva (${q.name})`));
      box.append(h('p', { class: 'hint' }, q.current ? `Respondendo agora: ${q.current.label}${q.lastAt ? ` (${ago(Date.now() - q.lastAt)})` : ''}${q.next ? ` · se ela recusar, a próxima é ${q.next.label}` : ''}.` : 'Nenhuma IA da fila respondeu nas últimas horas.'));
      box.append(h('ol', { class: 'ia-queue' }, ...q.items.map((x) => h('li', { class: x.current ? 'on' : x.next ? 'next' : '' },
        h('span', { class: 'card-title' }, x.label),
        h('span', { class: 'hint' }, x.provider),
        x.current ? h('span', { class: 'run r-running' }, '▶ agora') : x.next ? h('span', { class: 'run r-waiting' }, '⏭ próxima') : null,
        x.cooling ? h('span', { class: 'run r-stopped' }, '⏳ no limite') : null,
        h('span', { class: 'hint' }, x.ok || x.limited ? `24 h: ${x.ok} respostas${x.limited ? ` · ${x.limited} recusas por limite` : ''}${x.tokens ? ` · ${tok(x.tokens)}` : ''}` : 'sem uso em 24 h')))));
    } else if (v.omniError) box.append(h('p', { class: 'hint' }, `Não deu para ler a fila do OmniRoute (${v.omniError}).`));
    const central = Object.entries(config.fallbackState || {});
    if (central.length) {
      const names = new Map((result?.team || []).map((a) => [a.id, a.name]));
      box.append(h('p', { class: 'hint' }, `Trocados pela Central: ${central.map(([id, s]) => `${names.get(id) || id} → ${NAMES[s.on] || s.on}`).join(', ')}`));
    }
    if (v.log.length) box.append(h('details', {}, h('summary', { class: 'hint' }, 'Registro da reserva'), h('pre', { class: 'screen' }, v.log.join('\n'))));
    return box;
  }

  // Lançamento: os cards que a dona marcou como prioridade da abertura e como estão agora.
  const LAUNCH = /prioridade (de |do )?lan[çc]amento|\[lan[çc]amento[^\]]*\]|pr[ée].?requisito (de |do |para o )?lan[çc]amento|passo \d+\w? da (tabela|abertura)|trava a produ/i;
  // Nome do lançamento, quando a etiqueta tem um: "[Lançamento 1.6]" → "1.6".
  const launchName = (t) => (String(t).match(/\[lan[çc]amento\s+([^\]]+)\]/i) || [])[1]?.trim() || '';
  function launchState(c) {
    if (c.column === 'done') return ['✔️ concluído', 'r-review', 9];
    if (c.run?.state === 'running') return [RUN.running, 'r-running', 5];
    if (c.run?.state === 'waiting') return [RUN.waiting, 'r-waiting', 1];
    if (c.run?.state === 'stopped') return ['⏹ parou no meio', 'r-stopped', 0];
    if (c.run?.state === 'queued') return [RUN.queued, 'r-stopped', 2];
    if (c.run?.state === 'review') return ['✅ pronto: falta commit, push e Done', 'r-waiting', 3];
    if (c.column === 'todo') return ['📥 sem dono (A fazer)', 'r-stopped', 1];
    if (c.column === 'me') return ['🙋 com você', 'r-waiting', 1];
    return ['⏸ não começou', 'r-stopped', 2];
  }
  function launchBox() {
    const cards = officeCards().filter((c) => LAUNCH.test(c.title || ''));
    if (!cards.length) return null;
    const names = new Map(officeAgents().map((a) => [a.id, a.name]));
    const open = cards.filter((c) => c.column !== 'done').map((c) => ({ c, st: launchState(c) })).sort((a, b) => a.st[2] - b.st[2]);
    const done = cards.filter((c) => c.column === 'done');
    const stuck = open.filter((x) => x.st[2] <= 2).length;
    const names2 = [...new Set(cards.filter((c) => c.column !== 'done').map((c) => launchName(c.title)).filter(Boolean))];
    const box = section(`🚀 Lançamento${names2.length ? ` ${names2.join(', ')}` : ''}`, h('span', { class: 'count' }, `${done.length}/${cards.length} concluídos`));
    box.append(h('p', { class: 'hint' }, open.length ? (stuck ? `${stuck} parado(s) ou sem começar: a Central reenvia sozinha e cobra a coordenação.` : 'Tudo andando.') : 'Todos os cards do lançamento estão concluídos. 🎉'));
    if (open.length) box.append(h('ul', { class: 'mini-cards' }, ...open.map(({ c, st }) => h('li', {},
      h('span', { class: 'card-title', title: c.title }, c.title.replace(/^\[[^\]]*\]\s*/, '')),
      h('span', { class: 'hint' }, names.get(c.column) || (c.column === 'todo' ? 'A fazer' : c.column === 'me' ? 'Você' : '')),
      h('span', { class: `run ${st[1]}` }, st[0]),
      (c.run?.state === 'stopped' || (!c.run && names.has(c.column))) && Link.status() === 'on' ? btn('Entregar', () => startCard(c.id), 'small') : null))));
    box.append(h('details', {}, h('summary', { class: 'hint' }, 'Como incluir cards no próximo lançamento'), h('p', { class: 'hint' }, `Diga à coordenação${coordinator() ? ` (${coordinator().name})` : ''} que a atividade é pré-requisito do lançamento. Ela põe [Prioridade lançamento] (ou [Lançamento 1.6], com o nome) no começo do título do card, e ele aparece aqui sozinho. O card continua na raia do agente que faz; aqui é só para você ver rápido. Os concluídos descem para "Concluídos".`)));
    if (done.length) box.append(h('details', {}, h('summary', { class: 'hint' }, `Concluídos (${done.length})`), h('ul', { class: 'mini-cards' }, ...done.slice(-15).reverse().map((c) => h('li', {}, h('span', { class: 'card-title', title: c.title }, c.title.replace(/^\[[^\]]*\]\s*/, '')))))));
    return box;
  }

  // PRs abertos no GitHub do escritório (pelo gh do PC, junto com as Entregas).
  function prBox() {
    if (!window.central.deliveries) return null;
    loadDeliveries();
    const d = dlv.data;
    const pulls = d?.pulls;
    const box = section('🔀 PRs abertos', h('span', { class: 'count' }, pulls ? String(pulls.length) : '—'), 'pr-box');
    if (!d) return box.append(h('p', { class: 'hint' }, 'Lendo o GitHub…')), box;
    if (!pulls) return box.append(h('p', { class: 'hint' }, d.repo ? 'Precisa do gh logado no PC para ler os PRs.' : 'A pasta do escritório não tem repositório no GitHub.')), box;
    if (!pulls.length) return box.append(h('p', { class: 'hint' }, 'Nenhum PR aberto.')), box;
    box.append(h('ul', { class: 'mini-cards' }, ...pulls.slice(0, 8).map((p) => h('li', {},
      h('span', { class: 'card-title', title: p.title }, `#${p.number} ${p.draft ? '(rascunho) ' : ''}${p.title}`),
      h('span', { class: 'hint' }, `${p.branch} · ${ago(Date.now() - new Date(p.at).getTime())}`),
      btn('Abrir', () => window.central.openExternal(p.url), 'small')))));
    if (pulls.length > 8) box.append(h('p', { class: 'hint' }, `e mais ${pulls.length - 8}.`));
    return box;
  }

  function attentionBox() {
    const box = section('⚡ Atenção agora', h('span', { class: 'count' }, String(result.attention.length)));
    if (!result.attention.length) {
      box.append(h('p', { class: 'hint' }, 'Nada pedindo você agora. 🎉'));
      return box;
    }
    const ul = h('ul', { class: 'alerts' });
    for (const a of result.attention.slice(0, 14)) ul.append(attentionRow(a));
    if (result.attention.length > 14) ul.append(h('li', { class: 'hint' }, `e mais ${result.attention.length - 14}`));
    box.append(ul);
    return box;
  }

  function attentionRow(a) {
    const actions = h('span', { class: 'row-actions' });
    const on = Link.status() === 'on';
    if (a.action === 'approve' || a.action === 'open') actions.append(btn(a.action === 'approve' ? 'Ver e responder' : 'Abrir', () => openDrawer(a.agentId), 'small primary'));
    // Entregar card e dar ciente são trabalho da Central (no automático) e da coordenação, não da dona: sem botão aqui.
    if (a.action === 'board') actions.append(btn('Ver quadro', () => switchTab('board'), 'small'));
    if (a.action === 'link' && a.url) actions.append(btn('Abrir PR', () => window.central.openExternal(a.url), 'small'));
    if (!on) for (const b of actions.querySelectorAll('button.primary')) (b.disabled = true), (b.title = errText('offline'));
    return h('li', { class: `lvl-${a.level}${a.agentId ? ' row-open' : ''}`, onclick: a.agentId ? (e) => !e.target.closest('button, a') && openDrawer(a.agentId) : null }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'sr' }, a.level === 'high' ? 'Urgente: ' : a.level === 'medium' ? 'Importante: ' : 'Aviso: '), h('span', { class: 'alert-text', title: attentionText(a) }, attentionText(a)), actions);
  }

  // Concluídos por dia (barras) e criados por dia (linha), mesma escala: cards.
  function chartBox() {
    const box = section('📈 Últimos 14 dias');
    const s = result.series;
    const W = 640;
    const H = 180;
    const pad = { l: 28, r: 8, t: 12, b: 24 };
    const max = Math.max(4, ...s.map((d) => Math.max(d.done, d.created)));
    const nice = Math.ceil(max / 4) * 4;
    const x = (i) => pad.l + ((W - pad.l - pad.r) / s.length) * (i + 0.5);
    const y = (v) => H - pad.b - ((H - pad.t - pad.b) * v) / nice;
    const bw = Math.min(26, ((W - pad.l - pad.r) / s.length) * 0.6);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'chart');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `Concluídos por dia nos últimos 14 dias: ${s.map((d) => d.done).join(', ')}`);
    const add = (tag, attrs) => {
      const el = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.append(el);
      return el;
    };
    for (let i = 0; i <= 4; i++) {
      const v = (nice / 4) * i;
      add('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: 'grid' });
      add('text', { x: pad.l - 6, y: y(v) + 3, class: 'axis', 'text-anchor': 'end' }).textContent = String(v);
    }
    s.forEach((d, i) => {
      const bh = Math.max(0, y(0) - y(d.done));
      if (d.done) {
        const r = Math.min(4, bh / 2, bw / 2);
        const x0 = x(i) - bw / 2;
        const y0 = y(d.done);
        add('path', { class: 'bar', d: `M${x0},${y(0)} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${y(0)} Z` });
      }
      const label = new Date(`${d.day}T12:00:00`);
      if (i % 2 === s.length % 2 || i === s.length - 1) add('text', { x: x(i), y: H - 8, class: 'axis', 'text-anchor': 'middle' }).textContent = label.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
    });
    add('polyline', { class: 'line', points: s.map((d, i) => `${x(i)},${y(d.created)}`).join(' ') });
    s.forEach((d, i) => add('circle', { class: 'pt', cx: x(i), cy: y(d.created), r: 3 }));
    // Alvos de hover maiores que as marcas.
    const tip = h('div', { class: 'tip hidden' });
    s.forEach((d, i) => {
      const hit = add('rect', { class: 'hit', x: x(i) - (W - pad.l - pad.r) / s.length / 2, y: pad.t, width: (W - pad.l - pad.r) / s.length, height: H - pad.t - pad.b });
      hit.addEventListener('mouseenter', () => {
        const day = new Date(`${d.day}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
        tip.replaceChildren(h('b', {}, day), h('div', {}, h('i', { class: 'sw done' }), ` ${d.done} concluídos`), h('div', {}, h('i', { class: 'sw created' }), ` ${d.created} criados`), h('div', { class: 'hint' }, `⏱ ${dur(d.workedMs)} trabalhadas`));
        tip.classList.remove('hidden');
        tip.style.left = `${(x(i) / W) * 100}%`;
      });
      hit.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    });
    const legend = h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'sw done' }), ' Concluídos'), h('span', {}, h('i', { class: 'sw created line' }), ' Criados'));
    const wrap = h('div', { class: 'chart-wrap' }, svg, tip);
    const table = h(
      'details',
      { class: 'table-view' },
      h('summary', {}, 'Ver em tabela'),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Dia'), h('th', {}, 'Concluídos'), h('th', {}, 'Criados'), h('th', {}, 'Horas'))), h('tbody', {}, ...s.map((d) => h('tr', {}, h('td', {}, d.day), h('td', {}, d.done), h('td', {}, d.created), h('td', {}, dur(d.workedMs)))))),
    );
    box.append(legend, wrap, table);
    return box;
  }

  function goalsSummary() {
    const box = section('🎯 Metas', btn('Editar', () => switchTab('goals'), 'link'));
    if (!result.goals.length) {
      box.append(h('p', { class: 'hint' }, 'Nenhuma meta definida. '), btn('Definir metas', () => switchTab('goals'), 'small primary'));
      return box;
    }
    box.append(goalList(result.goals));
    return box;
  }

  function goalList(list) {
    const ul = h('ul', { class: 'goals' });
    for (const g of list) {
      ul.append(h('li', { class: g.ok ? 'ok' : 'bad' }, h('span', { class: 'goal-mark' }, g.ok ? '✓' : '!'), h('span', { class: 'goal-name' }, GOALS[g.key].label), h('span', { class: 'goal-val' }, `${fmtGoal(g, g.value)} / ${fmtGoal(g, g.target)}`)));
    }
    return ul;
  }

  function risksBox(limit) {
    const box = section('🛡 Riscos', limit ? btn('Ver tudo', () => switchTab('improve'), 'link') : null);
    const list = limit ? result.risks.slice(0, limit) : result.risks;
    if (!list.length) box.append(h('p', { class: 'hint' }, 'Nenhum risco nos dados agora.'));
    for (const r of list) {
      const t = riskText(r);
      box.append(h('div', { class: `item lvl-${r.level}` }, h('div', { class: 'item-title' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t.title), limit ? null : h('p', { class: 'item-why' }, t.why), h('p', { class: 'item-fix' }, '→ ', t.fix), limit ? null : toCardButton(t.title, `${t.why}\n\nSugestão: ${t.fix}`)));
    }
    return box;
  }

  function teamMini() {
    const box = section('👥 Equipe agora', btn('Ver agentes', () => switchTab('agents'), 'link'));
    const groups = { calling: [], working: [], idle: [], away: [], unknown: [] };
    for (const a of result.team) groups[a.status].push(a);
    for (const key of ['calling', 'working', 'idle', 'away', 'unknown']) {
      if (!groups[key].length) continue;
      box.append(h('div', { class: 'team-line' }, h('span', { class: `status s-${key}` }, `${STATUS[key]} · ${groups[key].length}`), h('span', { class: 'names' }, ...groups[key].map((a) => h('button', { type: 'button', class: 'chip', onclick: () => openDrawer(a.id) }, face(a.id, 'xs'), a.name)))));
    }
    const reserve = Object.entries(config.fallbackState || {});
    if (reserve.length) {
      const names = new Map(result.team.map((a) => [a.id, a.name]));
      box.append(h('div', { class: 'team-line' }, h('span', { class: 'status s-calling' }, `🔁 na reserva · ${reserve.length}`), h('span', { class: 'names' }, ...reserve.map(([id, s]) => h('span', { class: 'chip' }, `${names.get(id) || id} → ${NAMES[s.on] || s.on}`)))));
    }
    return box;
  }

  // ---------- Agentes ----------
  function agentsView(view) {
    const on = Link.status() === 'on';
    const head = section(`👥 Agentes · ${periodName()}`, h('span', { class: 'row-actions' }, h('span', { class: 'hint' }, on ? 'Clique num agente para ver a tela, responder e mandar recado.' : 'Conecte ao Mini Office para os controles.'), btn('+ Novo agente', () => openEditor('new'), 'small primary', 'Contratar um agente (nome sugerido, aparência sorteada ou escolhida)', !on)));
    const cols = [
      ['name', 'Agente'],
      ['status', 'Status'],
      ['open', 'Na coluna'],
      ['done', 'Concluídos'],
      ['share', '% do time'],
      ['leadMs', 'Tempo/card'],
      ['workedMs', 'Horas'],
      ['tokensToday', 'Tokens hoje'],
      ['tokensPerCard', 'Tokens/card'],
      ['lastDoneMs', 'Última entrega'],
      ['', 'Ações'],
    ];
    const order = { calling: 0, working: 1, idle: 2, away: 3, unknown: 4 };
    const rows = result.rows.slice().sort((a, b) => {
      const k = agentSort.key;
      let va = k === 'status' ? order[a.status] : a[k];
      let vb = k === 'status' ? order[b.status] : b[k];
      if (k === 'name') return agentSort.dir * String(va).localeCompare(String(vb), 'pt-BR');
      va = va ?? (k === 'lastDoneMs' ? Infinity : -Infinity);
      vb = vb ?? (k === 'lastDoneMs' ? Infinity : -Infinity);
      return agentSort.dir * (va - vb) || a.name.localeCompare(b.name, 'pt-BR');
    });
    const table = h('table', { class: 'agents' });
    table.append(
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ...cols.map(([key, label]) =>
            h(
              'th',
              { 'aria-sort': agentSort.key === key ? (agentSort.dir > 0 ? 'ascending' : 'descending') : null },
              key
                ? btn(`${label}${agentSort.key === key ? (agentSort.dir > 0 ? ' ↑' : ' ↓') : ''}`, () => {
                    agentSort = { key, dir: agentSort.key === key ? -agentSort.dir : key === 'name' || key === 'status' || key === 'lastDoneMs' ? 1 : -1 };
                    render();
                  }, 'th-btn')
                : label,
            ),
          ),
        ),
      ),
    );
    const tbody = h('tbody');
    for (const r of rows) {
      const actions = h('div', { class: 'row-actions' });
      if (r.status === 'calling') actions.append(btn('✋ Responder', () => openDrawer(r.id), 'small primary'));
      if (!r.running) actions.append(btn('▶ Ligar', () => act(`/api/agents/${r.id}/start`, {}, `${r.name} está entrando.`), 'small', 'Começa uma conversa nova'));
      if (r.nextCard && !r.runningCard) actions.append(btn('⏭ Próximo card', () => startCard(r.nextCard.id), 'small', r.nextCard.title));
      actions.append(btn('✉', () => openDrawer(r.id, true), 'small', 'Mandar recado'));
      actions.append(btn('✏️', () => openEditor(r.id), 'small', 'Editar informações (passa para o lado para os outros)'));
      if (r.running) actions.append(btn('⏹', () => stopAgent(r), 'small', 'Encerrar o turno (fecha a sessão; o agente continua na lista)'));
      if (!on) for (const b of actions.querySelectorAll('button')) (b.disabled = true), (b.title = errText('offline'));
      const tr = h(
        'tr',
        { class: `s-${r.status} row-open`, title: `Abrir o chat de ${r.name}`, onclick: (e) => !e.target.closest('button, a, input, select, textarea, label, summary') && openDrawer(r.id) },
        h('td', {}, h('div', { class: 'who' }, face(r.id, 'md'), h('div', {}, btn(r.name, () => openDrawer(r.id), 'agent-name'), h('div', { class: 'role' }, r.profession || 'sem cargo'), reserveChip(r), r.doing ? h('div', { class: 'doing', title: r.doing }, r.doing) : null))),
        h('td', {}, h('span', { class: `status s-${r.status}` }, statusText(r)), r.status === 'calling' && waitingSince.get(r.id) ? h('div', { class: 'role' }, ago(Date.now() - waitingSince.get(r.id))) : null),
        h('td', { class: 'n' }, num(r.open)),
        h('td', { class: 'n' }, num(r.done), r.donePrev ? h('div', { class: 'role' }, `antes: ${r.donePrev}`) : null),
        h('td', { class: 'n' }, shareBar(r.share)),
        h('td', { class: 'n' }, dur(r.leadMs)),
        h('td', { class: 'n' }, dur(r.workedMs)),
        h('td', { class: 'n' }, on ? tok(r.tokensToday) : '—'),
        h('td', { class: 'n' }, r.tokensPerCard ? tok(r.tokensPerCard) : '—'),
        h('td', { class: 'n' }, r.lastDoneMs === null ? 'nunca' : ago(r.lastDoneMs)),
        h('td', {}, actions),
      );
      tbody.append(tr);
    }
    table.append(tbody);
    head.append(h('div', { class: 'table-scroll' }, table));
    head.append(h('p', { class: 'hint' }, 'Tempo/card: mediana da criação à conclusão. Horas: relógio de ponto do Mini Office (só conta com a janela dele aberta). Tokens: entrada nova + saída + escrita de cache, como o Mini Office conta.'));
    view.append(head);
  }

  function shareBar(share) {
    const p = Math.round((share || 0) * 100);
    return h('span', { class: 'share' }, h('span', { class: 'share-bar' }, h('i', { style: `width:${p}%` })), `${p}%`);
  }

  async function stopAgent(r) {
    if (!confirm(`Encerrar o turno de ${r.name}? A sessão fecha; o agente continua na lista e pode voltar depois.`)) return;
    await act(`/api/agents/${r.id}/stop`, {}, `${r.name} saiu.`);
  }

  // O Mini Office só entrega uma vez: card que já foi entregue e parou (a sessão caiu) volta
  // como recado para o agente da coluna, com o id para ele ler os detalhes.
  function resumeText(c) {
    return `[Central] Retome o card que parou antes de terminar (id ${c.id}): ${c.title}\n\nLeia os detalhes com list_tasks e continue de onde parou. Ao terminar, entregue como de costume.`;
  }
  async function deliverCard(c) {
    if (c.startedAt && !c.recurring && c.column !== 'todo') return Link.api(`/api/agents/${c.column}/message`, { text: resumeText(c) });
    return Link.api('/api/boards/start', { cwd: officeCwd, id: c.id });
  }
  async function startCard(cardId) {
    const c = officeCards().find((x) => x.id === cardId);
    if (!c) return toast('Card não encontrado.', true);
    const r = await deliverCard(c);
    toast(r.error ? errText(r.error) : c.startedAt ? 'Card reenviado ao agente.' : 'Card entregue.', !!r.error);
    setTimeout(refreshLive, 1500);
  }

  // ---------- Gaveta do agente ----------
  let drawerData = null;
  let drawerFocusSay = false;
  async function openDrawer(id, focusSay = false) {
    if (drawerId !== id) {
      drawerDraft = '';
      drawerData = null;
      stopVoice(false);
    }
    drawerId = id;
    drawerFocusSay = focusSay;
    paintDrawer();
    await loadDrawer(id);
  }
  async function loadDrawer(id = drawerId) {
    if (!id || Link.status() !== 'on') return;
    const r = await Link.api(`/api/agents/${id}`);
    if (drawerId !== id) return;
    const next = r.error ? { error: r.error } : r;
    const same = JSON.stringify(next) === JSON.stringify(drawerData);
    drawerData = next;
    if (!same) paintDrawer();
  }
  // Com o painel aberto, a conversa se atualiza sozinha (como no Mini Office).
  setInterval(() => {
    if (drawerId && !document.hidden) loadDrawer();
  }, 4000);
  function closeDrawer() {
    drawerId = null;
    stopVoice(false);
    $('#drawer').classList.add('hidden');
  }

  // ---------- Voz: o reconhecimento de fala do navegador escreve no campo, ao vivo ----------
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let voice = null;
  // No PC (Electron) a fala é reconhecida no próprio computador (stt.js); no celular, pelo navegador.
  const localVoice = () => !window.CENTRAL_PHONE && !!window.CentralSTT;
  async function startLocalVoice(ta, button) {
    const rec = window.CentralSTT.recorder();
    const session = { rec, button, local: true };
    voice = session;
    button.classList.add('rec');
    button.textContent = '⏹';
    button.title = 'Gravando: clique para parar e transformar em texto';
    try {
      await rec.start();
    } catch (e) {
      voice = null;
      button.classList.remove('rec');
      button.textContent = '🎤';
      toast(/denied|NotAllowed|Permission/i.test(String(e?.name || e)) ? 'O microfone foi bloqueado. Libere o microfone para a Central nas configurações do sistema.' : `Não deu para ligar o microfone (${e?.message || e}).`, true);
    }
  }
  async function stopLocalVoice(s) {
    const b = s.button;
    b.classList.remove('rec');
    b.textContent = '⏳';
    b.disabled = true;
    try {
      const text = await s.rec.stop((msg) => (b.title = msg));
      if (text) {
        const box = $('#drawer textarea.composer');
        drawerDraft = `${(box?.value || drawerDraft).trim()} ${text}`.trim();
        if (box) {
          box.value = drawerDraft;
          box.focus();
        }
      } else toast('Não ouvi nada. Fale perto do microfone e tente de novo.', true);
    } catch (e) {
      toast(`A voz não funcionou (${String(e?.message || e).slice(0, 120)}). Confira a internet na primeira vez: ela baixa o modelo.`, true);
    } finally {
      const nb = $('#drawer button.mic') || b;
      nb.disabled = false;
      nb.textContent = '🎤';
      nb.title = 'Falar (a fala vira texto no campo; confira e envie)';
    }
  }
  function startVoice(ta, button) {
    if (localVoice()) return startLocalVoice(ta, button);
    let rec;
    try {
      rec = new Recognition();
    } catch {
      return toast('Não deu para ligar o microfone.', true);
    }
    rec.lang = 'pt-BR';
    rec.continuous = true;
    rec.interimResults = true;
    const base = ta.value.trim() ? `${ta.value.trim()} ` : '';
    const session = { rec, button };
    voice = session;
    button.classList.add('rec');
    button.textContent = '⏹';
    rec.onresult = (ev) => {
      if (voice !== session) return;
      let said = '';
      for (const r of ev.results) said += r[0].transcript;
      drawerDraft = base + said.trim();
      const box = $('#drawer textarea.composer') || ta;
      box.value = drawerDraft;
    };
    rec.onerror = (ev) => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') toast('O microfone foi bloqueado. Libere o microfone para a Central.', true);
      else if (ev.error === 'network') toast(window.CENTRAL_PHONE ? 'Sem internet para reconhecer a fala.' : 'Neste app do PC o reconhecimento de fala não está disponível. Use o microfone pela Central no celular, ou o ditado do sistema.', true);
      else if (ev.error !== 'no-speech' && ev.error !== 'aborted') toast('O microfone parou. Tente de novo.', true);
    };
    rec.onend = () => {
      if (voice === session) stopVoice();
    };
    try {
      rec.start();
    } catch {
      stopVoice();
      toast('Não deu para ligar o microfone.', true);
    }
  }
  function stopVoice(keep = true) {
    const s = voice;
    voice = null;
    if (!s) return;
    if (s.local) return keep ? stopLocalVoice(s) : (s.rec.cancel(), (s.button.textContent = '🎤'), s.button.classList.remove('rec'));
    s.button.classList.remove('rec');
    s.button.textContent = '🎤';
    try {
      s.rec.stop();
    } catch {}
  }

  // Segurar a barra de espaço = falar (no PC); soltar = para e vira texto. Toque rápido = espaço normal.
  // Enter envia. Fica no documento (não no campo) porque o painel se redesenha sozinho.
  let spaceHold = null;
  const editable = (el) => el && (el.matches('input, select, [contenteditable="true"]') || (el.matches('textarea') && !el.matches('textarea.composer')));
  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.code !== 'Space' || !drawerId || !localVoice() || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const t = document.activeElement;
      const inComposer = t?.matches?.('textarea.composer');
      if (!inComposer && (editable(t) || t?.matches?.('button, a'))) return;
      const ta = $('#drawer textarea.composer');
      const mic = $('#drawer button.mic');
      if (!ta || !mic) return;
      ev.preventDefault();
      if (ev.repeat || spaceHold) return;
      spaceHold = { inComposer, timer: setTimeout(() => {
        if (!spaceHold) return;
        spaceHold.rec = true;
        ta.focus();
        if (!voice) startVoice(ta, mic);
      }, 350) };
    },
    true,
  );
  document.addEventListener(
    'keyup',
    (ev) => {
      if (ev.code !== 'Space' || !spaceHold) return;
      ev.preventDefault();
      const hold = spaceHold;
      spaceHold = null;
      clearTimeout(hold.timer);
      if (hold.rec) {
        if (voice) stopVoice();
        return;
      }
      const ta = $('#drawer textarea.composer');
      if (hold.inComposer && ta) {
        ta.setRangeText(' ', ta.selectionStart, ta.selectionEnd, 'end');
        drawerDraft = ta.value;
      }
    },
    true,
  );

  const KEYS = [['up', '↑'], ['down', '↓'], ['enter', '⏎'], ['esc', 'Esc'], ['tab', 'Tab'], ['shiftTab', '⇧Tab'], ['ctrlC', '^C']];
  let drawerDraft = '';
  let drawerSent = []; // o que você mandou e ainda não apareceu na conversa

  async function pressKey(row, key) {
    const r = await act(`/api/agents/${row.id}/keys`, { key });
    if (r) setTimeout(() => loadDrawer(row.id), 500);
    return r;
  }
  // Comando de barra (/clear, /compact...): digita na tela e aperta Enter.
  async function slash(row, text) {
    const r = await act(`/api/agents/${row.id}/keys`, { text });
    if (!r) return null;
    await sleep(300);
    const e = await act(`/api/agents/${row.id}/keys`, { key: 'enter' }, `${text} enviado para ${row.name}.`);
    setTimeout(() => loadDrawer(row.id), 800);
    return e;
  }

  function bubble(m) {
    const mine = m.role === 'user';
    const time = m.pending ? '🕓' : m.at ? new Date(m.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
    return h('div', { class: `msg ${mine ? 'mine' : 'theirs'}` }, h('div', { class: 'msg-text' }, String(m.text || '').slice(0, 4000)), h('div', { class: 'msg-time' }, time));
  }

  function paintDrawer() {
    const el = $('#drawer');
    const row = result?.rows.find((r) => r.id === drawerId);
    if (!row) return closeDrawer();
    // Guarda o que você está escrevendo e onde estava a conversa: a tela se atualiza sem atrapalhar.
    const oldTa = el.querySelector('textarea.composer');
    const typing = oldTa && document.activeElement === oldTa;
    const sel = typing ? [oldTa.selectionStart, oldTa.selectionEnd] : null;
    const oldChat = el.querySelector('.chat');
    const atBottom = !oldChat || oldChat.scrollHeight - oldChat.scrollTop - oldChat.clientHeight < 60;
    const chatTop = oldChat?.scrollTop || 0;
    const openDetails = new Set([...el.querySelectorAll('details[data-k]')].filter((x) => x.open).map((x) => x.dataset.k));
    if (voice && !el.contains(voice.button)) stopVoice(false);

    el.classList.remove('hidden');
    const on = Link.status() === 'on';
    const d = drawerData;
    const kids = [
      h('div', { class: 'drawer-head' }, face(row.id, 'lg'), h('div', {}, h('h2', {}, row.name), h('div', { class: 'role' }, `${row.profession || 'sem cargo'} · ${row.provider || ''} ${row.model || ''}`), reserveChip(row)), h('span', { class: `status s-${row.status}` }, statusText(row)), btn('×', closeDrawer, 'close', 'Fechar')),
    ];
    let ta = null;
    if (!on) kids.push(h('p', { class: 'hint' }, errText('offline')));
    else if (!d) kids.push(h('p', { class: 'hint' }, 'Carregando…'));
    else if (d.error) kids.push(h('p', { class: 'hint' }, errText(d.error)));
    else {
      // Conversa: seus pedidos à direita, as respostas à esquerda.
      const messages = (d.chat || []).slice(-60);
      const said = new Set(messages.filter((m) => m.role === 'user').map((m) => String(m.text).trim()));
      drawerSent = drawerSent.filter((p) => p.id === row.id && !said.has(p.text) && Date.now() - p.at < 5 * 60000);
      const items = [...messages, ...drawerSent.map((p) => ({ role: 'user', text: p.text, pending: true }))].map(bubble);
      if (row.status === 'working') items.push(h('div', { class: 'msg theirs typing' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), h('span', { class: 'hint' }, row.doing || 'trabalhando…')));
      if (!items.length) items.push(h('p', { class: 'hint' }, d.tasks?.length ? 'Sem conversa nesta sessão ainda. Pedidos recentes abaixo.' : `Nenhuma mensagem com ${row.name} ainda.`));
      const chat = h('div', { class: 'chat' }, ...items);
      kids.push(chat);

      // Aprovação ou pergunta aberta na tela: as opções viram botões.
      if (d.menu?.options?.length) {
        const menu = h('div', { class: 'menu-box' }, h('div', { class: 'menu-q' }, `✋ ${d.menu.question || 'Pergunta na tela'}`));
        if (d.tool) menu.append(h('code', { class: 'tool' }, [d.tool.tool, d.tool.detail].filter(Boolean).join(': ').slice(0, 600)));
        const opts = h('div', { class: 'menu-opts' });
        for (const o of d.menu.options) {
          opts.append(
            btn(`${o.n}. ${o.label ?? o.text}`, async (ev) => {
              ev.target.disabled = true;
              const r = await act(`/api/agents/${row.id}/choose`, { option: o.n }, 'Resposta enviada.');
              if (r) setTimeout(() => loadDrawer(row.id), 800);
              else ev.target.disabled = false;
            }, o.n === d.menu.selected ? 'primary' : ''),
          );
        }
        menu.append(opts);
        kids.push(menu);
      }

      // Parado esperando uma tecla, sem menu numerado (aviso, "Enter to continue", Bash sem opções): ⏎ e Esc à vista.
      const nextOfRow = officeCards().find((c) => c.column === row.id && Auto.startable(c));
      if (row.running && !d.menu?.options?.length && !Fallback.waitsKey(d.screen) && row.status === 'calling' && !row.rawAttention) {
        // "Chamando você" sem pergunta nem menu: só avisou que parou. Não é com a dona: a Central entrega o próximo card,
        // manda continuar ou dá ciente sozinha em 3 min. Sem botão.
        kids.push(h('p', { class: 'hint' }, `${row.name} só avisou que parou. Não precisa de você: a Central ${nextOfRow ? 'entrega o próximo card' : 'manda continuar ou dá ciente'} sozinha.`));
      } else if (row.running && !d.menu?.options?.length && (Fallback.waitsKey(d.screen) || (row.status === 'calling' && row.attention !== 'reply'))) {
        kids.push(h('div', { class: 'menu-box' }, h('div', { class: 'menu-q' }, '✋ Esperando uma tecla na tela'), h('pre', { class: 'screen' }, Fallback.screenText(d.screen).split('\n').slice(-14).join('\n')), h('div', { class: 'menu-opts' }, btn('⏎ Continuar (Enter)', () => pressKey(row, 'enter'), 'primary'), btn('Esc', () => pressKey(row, 'esc')), btn('↑', () => pressKey(row, 'up')), btn('↓', () => pressKey(row, 'down')))));
      }

      // Escrever: Enter envia (Shift+Enter quebra a linha); 🎤 fala vira texto.
      const say = h('form', { class: 'say composer-box' });
      ta = h('textarea', { rows: 2, class: 'composer', placeholder: row.running ? `Mensagem para ${row.name}` : `${row.name} está fora: a mensagem liga o agente` });
      ta.value = drawerDraft;
      ta.addEventListener('input', () => (drawerDraft = ta.value));
      ta.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          say.requestSubmit();
        }
      });
      const mic = Recognition || localVoice() ? h('button', { type: 'button', class: 'mic', title: 'Falar (a fala vira texto no campo; confira e envie)', 'aria-label': 'Microfone' }, '🎤') : null;
      if (mic) mic.addEventListener('click', () => (voice ? stopVoice() : startVoice(ta, mic)));
      say.append(h('div', { class: 'composer-row' }, ta, mic, h('button', { type: 'submit', class: 'primary send' }, 'Enviar')), h('div', { class: 'say-row' }, h('span', { class: 'hint' }, `${localVoice() ? 'Segure espaço para falar · ' : ''}Enter envia · Shift+Enter quebra a linha · /clear vai direto para a tela`)));
      say.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        stopVoice(false);
        const text = ta.value.trim();
        if (!text) return;
        if (/^\/[a-z]/i.test(text) && row.running) {
          if (await slash(row, text)) ta.value = drawerDraft = '';
          return;
        }
        const r = await act(`/api/agents/${row.id}/message`, { text });
        if (r) {
          drawerSent.push({ id: row.id, text, at: Date.now() });
          ta.value = drawerDraft = '';
          paintDrawer();
          setTimeout(() => loadDrawer(row.id), 1500);
        }
      });
      kids.push(say);

      const controls = h('div', { class: 'row-actions' });
      if (!row.running) controls.append(btn('▶ Ligar (conversa nova)', () => act(`/api/agents/${row.id}/start`, {}, 'Entrando.'), 'small'));
      if (!row.running && d.canResume) controls.append(btn('↺ Continuar a última sessão', () => act(`/api/agents/${row.id}/start`, { resume: true }, 'Voltando à última sessão.'), 'small'));
      if (row.running) controls.append(btn('🧹 Limpar contexto (/clear)', () => confirm(`Limpar a conversa de ${row.name}? Ele começa do zero (o quadro e os arquivos continuam).`) && slash(row, '/clear'), 'small', 'Manda /clear: a conversa recomeça e gasta menos tokens'));
      if (row.running) controls.append(btn('⏹ Encerrar turno', () => stopAgent(row), 'small'));
      controls.append(btn('✏️ Editar informações', () => openEditor(row.id), 'small'));
      kids.push(controls);

      if (d.screen && row.running) {
        const keys = h('div', { class: 'keys' }, ...KEYS.map(([k, label]) => btn(label, () => act(`/api/agents/${row.id}/keys`, { key: k }).then(() => setTimeout(() => loadDrawer(row.id), 500)), 'small')));
        kids.push(h('details', { 'data-k': 'screen', open: openDetails.has('screen') || null }, h('summary', {}, '🖥 Tela e teclas'), h('pre', { class: 'screen' }, Fallback.screenText(d.screen).split('\n').slice(-30).join('\n')), keys));
      }
      const theirs = officeCards().filter((c) => c.column === row.id);
      if (theirs.length) kids.push(h('details', { 'data-k': 'cards', open: openDetails.has('cards') || null }, h('summary', {}, `Cards na coluna (${theirs.length})`), h('ul', { class: 'mini-cards' }, ...theirs.map((c) => h('li', {}, h('span', { class: 'card-title', title: c.title }, c.title), c.run ? h('span', { class: `run r-${c.run.state}` }, RUN[c.run.state] || c.run.state) : btn('Entregar', () => startCard(c.id), 'small'))))));
      if (d.tasks?.length) kids.push(h('details', { 'data-k': 'tasks', open: openDetails.has('tasks') || null }, h('summary', {}, 'Pedidos recentes'), h('ul', { class: 'mini-cards' }, ...d.tasks.map((t) => h('li', {}, h('span', { class: 'card-title', title: t.text }, t.text))))));
      if (d.usage) kids.push(h('p', { class: 'hint' }, `Tokens: hoje ${tok(d.usage.today?.tokens)} · 7 dias ${tok(d.usage.week?.tokens)} · total ${tok(d.usage.all?.tokens)}`));
    }
    const micWas = voice?.button;
    el.replaceChildren(...kids);
    // A voz continua no botão novo.
    if (micWas && ta) {
      const nb = el.querySelector('button.mic');
      if (nb) {
        voice.button = nb;
        nb.classList.add('rec');
        nb.textContent = '⏹';
      }
    }
    const chat = el.querySelector('.chat');
    if (chat) chat.scrollTop = atBottom ? chat.scrollHeight : chatTop;
    if (ta && (typing || drawerFocusSay)) {
      drawerFocusSay = false;
      ta.focus();
      if (sel) ta.setSelectionRange(sel[0], sel[1]);
    }
  }

  // ---------- Quadro ----------
  const RUN = { queued: '⏳ na fila', running: '⚙️ trabalhando', waiting: '✋ esperando você', review: '✅ terminou, revise', stopped: '⏹ parou' };

  function board(view) {
    const on = Link.status() === 'on';
    const cards = officeCards();
    const agents = officeAgents();
    const names = new Map(agents.map((a) => [a.id, a.name]));
    const open = cards.filter((c) => c.column !== 'done');
    const bar = section('📋 Quadro', on ? btn('⏭ Entregar o próximo card a todos que estão livres ou fora', bulkStart, 'small primary') : h('span', { class: 'hint' }, 'Conecte ao Mini Office para mexer no quadro.'));
    bar.append(newCardForm(agents, on));
    view.append(bar);

    const columns = [{ id: 'todo', name: 'A fazer' }, { id: 'me', name: files.me.name || 'Você' }, ...agents.map((a) => ({ id: a.id, name: a.name }))];
    const known = new Set(columns.map((c) => c.id));
    const grid = h('div', { class: 'board' });
    for (const col of columns) {
      const list = open.filter((c) => (known.has(c.column) ? c.column : 'todo') === col.id).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (!list.length && col.id !== 'todo') continue;
      const box = h('div', { class: 'col-box' }, h('div', { class: 'col-head' }, h('b', {}, col.name), h('span', { class: 'count' }, String(list.length))));
      for (const c of list) {
        const age = c.createdAt ? Date.now() - new Date(c.createdAt).getTime() : null;
        const move = h('select', { class: 'move', 'aria-label': 'Mover para', disabled: !on || null });
        move.append(h('option', { value: '' }, 'Mover para…'), h('option', { value: 'todo' }, 'A fazer'), h('option', { value: 'me' }, files.me.name || 'Você'), ...agents.map((a) => h('option', { value: a.id }, a.name)), h('option', { value: 'done' }, 'Concluído'));
        move.addEventListener('change', async () => {
          if (!move.value) return;
          const target = move.value;
          move.blur();
          await act('/api/boards/move', { cwd: officeCwd, id: c.id, column: target }, `Card movido para ${target === 'todo' ? 'A fazer' : target === 'done' ? 'Concluído' : target === 'me' ? 'você' : names.get(target)}.`);
        });
        const canStart = names.has(c.column) && (!c.run || c.run.state === 'stopped' || c.run.state === 'review');
        box.append(
          h(
            'div',
            { class: `bcard ${age > 3 * DAY ? 'old' : ''}` },
            h('div', { class: 'bcard-title', title: c.title }, c.title),
            h('div', { class: 'bcard-meta' }, c.run ? h('span', { class: `run r-${c.run.state}` }, RUN[c.run.state] || c.run.state) : null, age !== null ? h('span', {}, `criado ${ago(age)}`) : null, c.from ? h('span', {}, `de ${c.from}`) : null),
            h('div', { class: 'bcard-actions' }, canStart ? btn('▶ Entregar', () => startCard(c.id), 'small', 'Manda para o agente começar', !on) : null, move),
          ),
        );
        if (!on) box.lastChild.querySelectorAll('button').forEach((b) => (b.disabled = true));
      }
      grid.append(box);
    }
    view.append(grid);
  }

  function newCardForm(agents, on) {
    const form = h('form', { class: 'new-card' });
    const title = h('input', { type: 'text', placeholder: 'Novo card: o que precisa ser feito', maxlength: 300, 'aria-label': 'Título do card' });
    const details = h('textarea', { rows: 2, placeholder: 'Detalhes (opcional): objetivo, o que é "pronto", arquivos…', 'aria-label': 'Detalhes do card' });
    const column = h('select', { 'aria-label': 'Coluna' }, h('option', { value: 'todo' }, 'A fazer'), h('option', { value: 'me' }, files.me.name || 'Você'), ...agents.map((a) => h('option', { value: a.id }, a.name)));
    const startBox = h('input', { type: 'checkbox', id: 'nc-start' });
    form.append(title, details, h('div', { class: 'say-row' }, column, h('label', { for: 'nc-start' }, startBox, ' entregar agora'), h('button', { type: 'submit', class: 'primary', disabled: !on || null }, 'Criar card')));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!title.value.trim()) return;
      const r = await act('/api/boards/add', { cwd: officeCwd, title: title.value.trim(), details: details.value, column: column.value, start: startBox.checked && !['todo', 'me'].includes(column.value) }, 'Card criado.');
      if (r) {
        title.value = '';
        details.value = '';
        document.activeElement?.blur();
      }
    });
    return form;
  }

  async function bulkStart() {
    const targets = result.rows.filter((r) => r.nextCard && !r.runningCard && (!r.running || r.status === 'idle'));
    if (!targets.length) return toast('Ninguém livre com card na coluna.');
    if (!confirm(`Entregar o próximo card para ${targets.length} agente(s)?\n\n${targets.map((r) => `• ${r.name}: ${r.nextCard.title.slice(0, 80)}`).join('\n')}\n\nQuem está fora vai ser ligado.`)) return;
    let ok = 0;
    for (const r of targets) {
      const res = await deliverCard(r.nextCard);
      if (!res.error) ok++;
    }
    toast(`${ok} de ${targets.length} cards entregues.`, ok < targets.length);
    refreshLive();
  }

  // ---------- Riscos e melhorias ----------
  function coordinator() {
    const agents = officeAgents();
    return agents.find((a) => a.id === config.coordinator) || Team.pickCoordinator(agents) || null;
  }
  // As ferramentas da Central para a coordenação (answer_permission, attention_now, attention_ack) existem
  // onde o servidor "central" está ligado: Codex ("npm run coordenacao:codex"), Claude ("npm run
  // coordenacao:claude") e a reserva gratuita (sempre). Em outra CLI a coordenadora não as tem: a Central
  // não pede que use, e pedido de permissão fica com a dona.
  function coordTools() {
    const c = coordinator();
    if (!c) return false;
    const live = liveAgent(c.id) || {};
    const provider = live.provider || c.provider || 'claude';
    const has = files?.centralTools || {};
    if (provider === 'codex') return !!has.codex;
    if (provider === 'claude') return !!has.claude;
    return /ia-gratuita/.test(live.command || c.command || files?.customCommand || '');
  }

  function toCardButton(title, details) {
    const who = coordinator();
    const on = Link.status() === 'on';
    return btn(who ? `+ Card para ${who.name}` : '+ Criar card', async () => {
      await act('/api/boards/add', { cwd: officeCwd, title: `Melhoria de processo: ${title}`.slice(0, 300), details: `${details}\n\n(Criado pela Central dos Agentes a partir dos números do quadro.)`, column: who ? who.id : 'todo', start: false }, who ? `Card criado na coluna de ${who.name}.` : 'Card criado em A fazer.');
    }, 'small', who ? `Cria um card na coluna de ${who.name} (não entrega; você decide quando)` : 'Cria um card em A fazer', !on);
  }

  function improve(view) {
    const grid = h('div', { class: 'grid even' });
    const left = h('div', { class: 'col' });
    const right = h('div', { class: 'col' });
    left.append(risksBox(0));
    const ins = section('💡 Sugestões de processo');
    for (const i of result.insights) {
      const t = insightText(i);
      ins.append(h('div', { class: 'item' }, h('div', { class: 'item-title' }, t.title), h('p', { class: 'item-fix' }, '→ ', t.fix), i.key === 'allGood' ? null : toCardButton(t.title, `Sugestão: ${t.fix}`)));
    }
    const gaps = section('🧩 Lacunas', h('span', { class: 'hint' }, 'o que falta para o time e para os números serem confiáveis'));
    if (!result.gaps.length) gaps.append(h('p', { class: 'hint' }, 'Nenhuma lacuna encontrada.'));
    for (const g of result.gaps) {
      const t = gapText(g);
      gaps.append(h('div', { class: 'item' }, h('div', { class: 'item-title' }, t.title), h('p', { class: 'item-fix' }, '→ ', t.fix)));
    }
    right.append(ins, gaps);
    grid.append(left, right);
    view.append(grid, h('p', { class: 'hint foot' }, 'Riscos e sugestões saem só dos números do Mini Office (quadro, horas, tokens, uso da conta), com regras fixas. São pistas para investigar, não diagnóstico. "+ Card" cria o card sem entregar: você decide quando.'));
  }

  // ---------- Metas e alertas ----------
  function goalsView(view) {
    const box = section('🎯 Metas', h('span', { class: 'hint' }, 'Deixe em branco para não acompanhar.'));
    const form = h('form', { class: 'goals-form' });
    const goals = config.goals || {};
    const now = new Map(result.goals.map((g) => [g.key, g]));
    for (const [key, g] of Object.entries(GOALS)) {
      const cur = now.get(key);
      const input = h('input', { type: 'number', min: '0', step: g.step, name: key, value: goals[key] ?? '', 'aria-label': g.label });
      form.append(h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, g.label), h('span', { class: 'goal-input' }, input, h('span', { class: 'unit' }, g.unit)), h('span', { class: `goal-now ${cur ? (cur.ok ? 'ok' : 'bad') : ''}` }, cur ? `agora: ${fmtGoal(cur, cur.value)} ${cur.ok ? '✓' : '!'}` : '')));
    }
    const sound = h('input', { type: 'checkbox', id: 'g-sound', checked: config.sound !== false || null });
    const autoDoneBox = h('input', { type: 'checkbox', id: 'g-autodone', checked: config.autoDone || null });
    const coord = h('select', { id: 'g-coord' }, h('option', { value: '' }, 'Automático (cargo com "coordena…")'), ...officeAgents().map((a) => h('option', { value: a.id, selected: a.id === config.coordinator || null }, a.name)));
    form.append(
      h('label', { class: 'check' }, autoDoneBox, ' Não espero minha revisão: card que o agente terminou vai sozinho para Concluído (menos os de espera da coordenação)'),
      boardWriteMissing ? h('p', { class: 'hint bad' }, 'O seu Mini Office ainda não deixa mover nem criar cards pela conexão (falta a atualização). Concluir sozinho, "+ Card" e mover cards voltam a funcionar quando ele for atualizado.') : '',
      h('label', { class: 'check' }, sound, ' Tocar os sons do Mini Office (terminou, pergunta ou pedido de permissão)', ' ', btn('▶ Ouvir', () => { chime('reply'); setTimeout(() => chime('urgent'), 700); }, 'small')),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Quem recebe os cards de melhoria'), coord, h('span', {})),
      h('div', { class: 'say-row' }, h('span', {}), h('button', { type: 'submit', class: 'primary' }, 'Salvar')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const next = {};
      for (const key of Object.keys(GOALS)) {
        const v = form.elements[key].value.trim();
        if (v !== '') next[key] = Number(v);
      }
      config = await window.central.setConfig({ goals: next, sound: sound.checked, autoDone: autoDoneBox.checked, coordinator: coord.value || null });
      document.activeElement?.blur();
      toast('Metas salvas.');
      render();
    });
    box.append(form);
    if (result.goals.length) box.append(h('h3', {}, 'Situação agora'), goalList(result.goals));
    const dataBox = section('📁 Pasta de dados do Mini Office');
    const dir = h('input', { type: 'text', value: config.dataDir || '', placeholder: files.dir, 'aria-label': 'Pasta de dados' });
    dataBox.append(
      h('p', { class: 'hint' }, `Lendo de ${files.dir}. A Central só lê esta pasta; nunca escreve nela.`),
      h('div', { class: 'say-row' }, dir, btn('Usar esta pasta', async () => {
        config = await window.central.setConfig({ dataDir: dir.value.trim() || null });
        document.activeElement?.blur();
        await readFiles();
      }, 'small')),
    );
    if (window.CENTRAL_PHONE) view.append(notifyBox(), box, autoBox(), relayBox(), cleanBox(), fallbackBox());
    else view.append(notifyBox(), box, autoBox(), relayBox(), cleanBox(), fallbackBox(), phoneBox(), dataBox);
  }

  function fallbackBox() {
    const cfg = fbCfg();
    const box = section('🔁 Reserva quando o limite acaba', h('span', { class: `status ${cfg.enabled ? 's-working' : 's-away'}` }, cfg.enabled ? 'ligada' : 'desligada'));
    box.append(h('p', { class: 'hint' }, 'Quando o limite do Claude acaba, o agente vai para o Codex; se o Codex também acabou, vai para a IA gratuita (OpenCode, modelos grátis) e, por último, para o modelo local. Quando o limite volta, ele volta para a ferramenta de antes. Ninguém é trocado no meio de um trabalho ou de uma pergunta para você. Precisa da conexão ao vivo e da Central aberta.'));
    const form = h('form', { class: 'goals-form' });
    const enabled = h('input', { type: 'checkbox', id: 'fb-on', checked: cfg.enabled || null });
    const chain = h('input', { type: 'checkbox', id: 'fb-chain', checked: cfg.chain || null });
    const restore = h('input', { type: 'checkbox', id: 'fb-restore', checked: cfg.restore || null });
    const threshold = h('input', { type: 'number', min: '50', max: '100', step: '1', value: cfg.threshold, 'aria-label': 'Limite' });
    const command = h('input', { type: 'text', value: config.fallback?.freeCommand || '', placeholder: launcherCommand() || 'lançador da Central', 'aria-label': 'Comando da IA gratuita' });
    const model = h('textarea', { rows: 5, 'aria-label': 'Modelos grátis, em ordem' });
    model.value = cfg.freeModels.join('\n');
    const codexModel = h('input', { type: 'text', value: cfg.codexModel, placeholder: 'vazio = padrão do Mini Office', 'aria-label': 'Modelo do Codex' });
    const found = h('span', { class: 'goal-now' }, 'conferindo…');
    window.central.which(config.fallback?.freeCommand || 'opencode').then((p) => {
      found.textContent = window.CENTRAL_PHONE ? '' : p ? `instalado: ${p}` : 'não encontrei o OpenCode neste PC (npm install -g opencode-ai)';
      found.className = `goal-now ${p ? 'ok' : 'bad'}`;
    });
    form.append(
      h('label', { class: 'check' }, enabled, ' Ligar a reserva automática'),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Considerar que acabou a partir de'), h('span', { class: 'goal-input' }, threshold, h('span', { class: 'unit' }, '% da janela')), h('span', {})),
      h('label', { class: 'check' }, chain, ' Tentar o Codex antes da IA gratuita (agentes do Claude)'),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Modelo no Codex'), codexModel, h('span', {})),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Modelos grátis, em ordem (um por linha). Quando um bate limite, vai para o próximo. "ollama/..." roda no seu PC, sem limite.'), model, found),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Comando (deixe vazio para o lançador da Central, que dá as ferramentas de equipe e o contexto)'), command, h('span', {})),
      h('label', { class: 'check' }, restore, ' Voltar para a ferramenta de antes quando o limite reiniciar'),
      h('div', { class: 'say-row' }, h('span', { class: 'hint' }, 'Na reserva o agente mantém a persona, as regras do projeto, as ferramentas de equipe (passar tarefa, quadro, notas) e as últimas mensagens da conversa. O card que estava no meio é retomado sozinho. Na volta, ele recebe um resumo do que fez na reserva.'), h('button', { type: 'submit', class: 'primary' }, 'Salvar')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      config = await window.central.setConfig({ fallback: { enabled: enabled.checked, chain: chain.checked, restore: restore.checked, threshold: Number(threshold.value) || 95, freeCommand: command.value.trim(), freeModels: model.value.split('\n').map((x) => x.trim()).filter(Boolean), codexModel: codexModel.value.trim() } });
      document.activeElement?.blur();
      toast('Reserva salva.');
      render();
    });
    box.append(form);
    const now = Object.entries(config.fallbackState || {});
    if (now.length) {
      const names = new Map((files?.agents || []).map((a) => [a.id, a.name]));
      box.append(h('h3', {}, 'Na reserva agora'), h('ul', { class: 'mini-cards' }, ...now.map(([id, s]) => h('li', {}, h('span', { class: 'card-title' }, `${names.get(id) || id}: ${NAMES[s.on] || s.on} (era ${NAMES[s.original.provider] || s.original.provider})`), btn('Voltar agora', () => restoreNow(id), 'small')))));
    }
    const log = config.fallbackLog || [];
    if (log.length) box.append(h('h3', {}, 'Últimas trocas'), h('ul', { class: 'mini-cards' }, ...log.slice(0, 10).map((l) => h('li', {}, h('span', { class: 'card-title' }, l.error ? `${l.name}: não deu para trocar (${errText(l.error)})` : l.text), h('span', { class: 'hint' }, new Date(l.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }))))));
    return box;
  }

  async function restoreNow(id) {
    const s = config.fallbackState?.[id];
    if (!s) return;
    const fields = { provider: s.original.provider, model: s.original.model || '', effort: s.original.effort || '', command: s.original.command || '' };
    const r = await setTool(id, fields);
    if (r.error) return toast(errText(r.error), true);
    toast(`Voltou para o ${NAMES[s.original.provider] || s.original.provider}.`);
    recap({ id, fields }, s).catch(() => {});
    const state = { ...(config.fallbackState || {}) };
    delete state[id];
    config = await window.central.setConfig({ fallbackState: state });
    render();
  }

  // ---------- Imagens dos agentes ----------
  function face(agentOrId, size = 'sm') {
    const a = typeof agentOrId === 'string' ? (files?.agents || []).find((x) => x.id === agentOrId) : agentOrId;
    const src = a?.appearance ? Avatars.url(a.appearance) : null;
    if (src) return h('img', { class: `face face-${size}`, src, alt: '' });
    return h('span', { class: `face face-${size} face-letter`, 'aria-hidden': 'true' }, (a?.name || '?').slice(0, 1).toUpperCase());
  }

  // ---------- Editar agentes (passa para o lado sem sair da tela) ----------
  const PROVIDERS = [['claude', 'Claude'], ['codex', 'Codex'], ['custom', 'Outra CLI (IA gratuita)']];
  const EFFORTS = [['', 'padrão'], ['low', 'baixo'], ['medium', 'médio'], ['high', 'alto'], ['xhigh', 'muito alto'], ['max', 'máximo']];
  const editor = { id: null, profile: null, dirty: false, busy: false, pending: null, look: null, form: null, showParts: false };
  // Nome sugerido para agente novo: um primeiro nome que ainda não está em uso no escritório.
  const NAME_IDEAS = ['Ana', 'Bruno', 'Clara', 'Daniel', 'Eva', 'Fábio', 'Gabi', 'Hugo', 'Íris', 'Jonas', 'Kátia', 'Léo', 'Marina', 'Nina', 'Otto', 'Paulo', 'Renata', 'Raul', 'Sara', 'Téo', 'Sílvia', 'Vera', 'Wagner', 'Yara', 'Tânia', 'Alice', 'Bento', 'Cecília', 'Davi', 'Estela', 'Flora', 'Gael', 'Heloísa', 'Ivo', 'Joana', 'Laura', 'Mateus', 'Noah', 'Olga', 'Pietra'];
  function suggestName(current = '') {
    const used = new Set((files?.agents || []).map((a) => (a.name || '').toLowerCase()));
    const free = NAME_IDEAS.filter((n) => !used.has(n.toLowerCase()) && n !== current);
    const pool = free.length ? free : NAME_IDEAS.filter((n) => n !== current);
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const ROW_LABELS = { skin: 'Pele', look: 'Estilo', hairStyle: 'Cabelo', hair: 'Cor do cabelo', eyes: 'Olhos', facialHair: 'Barba', topStyle: 'Blusa', top: 'Cor da blusa', topAccent: 'Detalhe da blusa', bottomStyle: 'Calça ou saia', bottom: 'Cor da calça', shoes: 'Sapatos', accessory: 'Acessório', accessoryColor: 'Cor do acessório', lanyard: 'Crachá' };
  const Av = () => (typeof HabblaudAvatar !== 'undefined' ? HabblaudAvatar : null);
  let editorEl = null;

  function editList() {
    return officeAgents();
  }

  async function openEditor(id) {
    if (!editorEl) {
      editorEl = h('div', { class: 'editor-wrap hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Editar agente' });
      document.body.append(editorEl);
      let x0 = null;
      let y0 = null;
      editorEl.addEventListener('touchstart', (e) => {
        if (e.target.closest('textarea, input, select')) return (x0 = null);
        x0 = e.touches[0].clientX;
        y0 = e.touches[0].clientY;
      }, { passive: true });
      editorEl.addEventListener('touchend', (e) => {
        if (x0 === null) return;
        const dx = e.changedTouches[0].clientX - x0;
        const dy = e.changedTouches[0].clientY - y0;
        x0 = null;
        if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) stepEditor(dx < 0 ? 1 : -1);
      });
      document.addEventListener('keydown', (e) => {
        if (!editor.id) return;
        if (e.key === 'Escape') closeEditor();
        else if (e.altKey && e.key === 'ArrowRight') stepEditor(1);
        else if (e.altKey && e.key === 'ArrowLeft') stepEditor(-1);
        else if ((e.ctrlKey || e.metaKey) && e.key === 's') {
          e.preventDefault();
          saveEditor();
        }
      });
    }
    editor.id = id;
    editor.profile = null;
    editor.dirty = false;
    editor.pending = null;
    editor.look = null;
    editorEl.classList.remove('hidden');
    paintEditor();
    const [form, r] = await Promise.all([editor.form ? Promise.resolve(editor.form) : Link.api('/api/form'), id === 'new' ? Promise.resolve(null) : Link.api(`/api/agents/${id}/profile`)]);
    if (editor.id !== id) return;
    if (!form.error) editor.form = form;
    if (id === 'new') {
      const d = editor.form?.defaults || {};
      editor.profile = { name: suggestName(), profession: '', instructions: '', provider: d.provider || 'claude', model: d.model || '', effort: d.effort || '', command: '', appearance: null, cwd: officeCwd };
      editor.dirty = true; // agente novo: só existe depois de salvar
    } else editor.profile = r.error ? { error: r.error } : r;
    editor.look = editor.profile?.appearance || (Av() ? Av().randomAppearance() : null);
    paintEditor();
  }

  function closeEditor() {
    if (editor.dirty && !confirm('Fechar sem salvar as mudanças?')) return;
    editor.id = null;
    editorEl?.classList.add('hidden');
  }

  function goEditor(id) {
    if (!id || id === editor.id) return;
    if (editor.dirty) {
      editor.pending = id;
      return paintEditor();
    }
    openEditor(id);
  }

  function stepEditor(dir) {
    const list = editList();
    const i = list.findIndex((a) => a.id === editor.id);
    if (!list.length) return;
    if (i < 0) return goEditor(list[dir > 0 ? 0 : list.length - 1].id);
    goEditor(list[(i + dir + list.length) % list.length].id);
  }

  function readForm() {
    const f = editorEl.querySelector('form');
    if (!f) return null;
    const v = (name) => f.elements[name]?.value ?? '';
    return { name: v('name').trim(), profession: v('profession').trim(), instructions: v('instructions'), provider: v('provider'), model: v('model').trim(), effort: v('effort'), command: v('command').trim(), cwd: v('cwd') };
  }

  async function saveEditor() {
    if (!editor.id || !editor.profile || editor.profile.error || editor.busy) return false;
    const fields = readForm();
    if (!fields.name) return toast('O nome não pode ficar vazio.', true), false;
    const row = result?.team.find((a) => a.id === editor.id);
    if (row?.status === 'working' && !confirm(`${fields.name} está trabalhando agora. No Mini Office, salvar nome, cargo, instruções, ferramenta, modelo ou comando reinicia o agente e corta o que ele está fazendo. Salvar mesmo assim?`)) return false;
    editor.busy = true;
    const isNew = editor.id === 'new';
    const keepForm = readForm();
    paintEditor(keepForm);
    const body = { ...editor.profile, ...fields, appearance: editor.look || editor.profile.appearance || undefined };
    delete body.parked;
    delete body.office;
    if (isNew) body.cwd = fields.cwd || officeCwd;
    else delete body.cwd;
    const r = await Link.api(isNew ? '/api/agents' : `/api/agents/${editor.id}/profile`, body);
    editor.busy = false;
    if (r.error) {
      toast(errText(r.error), true);
      paintEditor(keepForm);
      return false;
    }
    editor.dirty = false;
    if (isNew) {
      toast(`${fields.name} contratado e já entrando no escritório.`);
      setTimeout(async () => {
        await readFiles();
        refreshLive();
        if (r.id && editor.id === 'new') openEditor(r.id);
      }, 900);
      return true;
    }
    editor.profile = { ...editor.profile, ...fields, appearance: body.appearance };
    toast(r.restarted ? `${fields.name} salvo e reiniciado com as informações novas.` : `${fields.name} salvo.`);
    setTimeout(async () => {
      await readFiles();
      refreshLive();
    }, 700);
    paintEditor();
    return true;
  }

  // Aparência: sorteio ou escolha item por item, com as regras do desenho do Mini Office.
  function looksPanel() {
    const A = Av();
    const box = h('div', { class: 'looks' });
    if (!A || !editor.look) {
      box.append(h('p', { class: 'hint' }, 'As imagens chegam do Mini Office pela conexão ao vivo. Assim que chegarem, dá para sortear ou escolher a aparência aqui.'));
      return box;
    }
    const set = (look) => {
      const keep = editorEl.querySelector('form') ? readForm() : null;
      editor.look = look;
      editor.dirty = true;
      paintEditor(keep);
    };
    let preview = null;
    try {
      preview = A.fullBodyCanvas(editor.look, 3);
      preview.className = 'look-preview';
    } catch {}
    const actions = h('div', { class: 'look-actions' },
      btn('🎲 Sortear aparência', () => set(A.randomAppearance()), 'small primary'),
      btn(editor.showParts ? 'Esconder os itens' : '🎨 Escolher os itens', () => {
        editor.showParts = !editor.showParts;
        paintEditor(editorEl.querySelector('form') ? readForm() : null);
      }, 'small'));
    box.append(h('div', { class: 'look-top' }, preview || face({ appearance: editor.look }, 'lg'), actions));
    if (editor.showParts) {
      const options = A.editorOptions(editor.look);
      const parts = h('div', { class: 'look-parts' });
      for (const g of A.EDITOR_GROUPS || []) {
        const group = h('div', { class: 'look-group' });
        for (const r of g.rows) {
          if (A.rowVisible && !A.rowVisible(r, editor.look)) continue;
          const opts = h('div', { class: 'look-opts' });
          for (const v of options[r.key] || []) {
            const isColor = r.kind === 'color';
            const conflict = A.editorConflict ? A.editorConflict(editor.look, r.key, v) : null;
            const label = isColor ? v : A.styleLabel ? A.styleLabel(r.key, v) : String(v);
            const b = h('button', { type: 'button', class: `${isColor ? 'swatch' : 'chip'}${(editor.look[r.key] ?? '') === v ? ' on' : ''}`, title: conflict || label, 'aria-disabled': conflict ? 'true' : null, onclick: () => !conflict && set(A.fitToOptions({ ...editor.look, [r.key]: v })) }, isColor ? '' : label);
            if (isColor) b.style.setProperty('--swatch', v);
            opts.append(b);
          }
          group.append(h('div', { class: 'look-row' }, h('span', { class: 'look-label' }, ROW_LABELS[r.key] || r.key), opts));
        }
        if (group.childNodes.length) parts.append(group);
      }
      box.append(parts);
    }
    return box;
  }

  function paintEditor(keepOverride) {
    if (!editorEl || !editor.id) return;
    const list = editList();
    const i = list.findIndex((a) => a.id === editor.id);
    const isNew = editor.id === 'new';
    const a = isNew ? { id: 'new', name: editor.profile?.name || 'Novo agente', appearance: editor.look } : { ...(list[i] || (files?.agents || []).find((x) => x.id === editor.id) || { id: editor.id, name: '…' }), appearance: editor.look || (list[i] || {}).appearance };
    const on = Link.status() === 'on';
    const pick = h('select', { class: 'editor-pick', 'aria-label': 'Escolher agente', onchange: (e) => goEditor(e.target.value) }, isNew ? h('option', { value: 'new', selected: true }, '+ Novo agente') : null, ...list.map((x) => h('option', { value: x.id, selected: x.id === editor.id || null }, `${x.name}${x.profession ? ` · ${x.profession}` : ''}`)));
    const head = h(
      'div',
      { class: 'editor-head' },
      btn('‹', () => stepEditor(-1), 'nav', 'Agente anterior (Alt+←)'),
      face(a, 'lg'),
      h('div', { class: 'editor-who' }, pick, h('div', { class: 'role' }, isNew ? 'Agente novo: ele entra no escritório quando você salvar' : i >= 0 ? `${i + 1} de ${list.length} · deslize para o lado ou use Alt+← →` : '')),
      btn('›', () => stepEditor(1), 'nav', 'Próximo agente (Alt+→)'),
      btn('×', closeEditor, 'close', 'Fechar (Esc)'),
    );
    // A tira com todos: toque para pular direto.
    const strip = h('div', { class: 'editor-strip' }, h('button', { type: 'button', class: `strip-item new${isNew ? ' on' : ''}`, title: 'Contratar um agente novo', onclick: () => goEditor('new') }, h('span', { class: 'face face-sm face-letter' }, '+'), h('span', {}, 'Novo')), ...list.map((x) => h('button', { type: 'button', class: `strip-item${x.id === editor.id ? ' on' : ''}`, title: x.name, onclick: () => goEditor(x.id) }, face(x, 'sm'), h('span', {}, x.name))));
    const kids = [head, strip];
    if (editor.pending) {
      const next = list.find((x) => x.id === editor.pending);
      kids.push(
        h('div', { class: 'editor-pending' },
          h('span', {}, isNew ? `O agente novo ainda não foi salvo. Antes de ir para ${next?.name || 'o próximo'}:` : `Você mudou ${editor.profile?.name || a.name}. Antes de ir para ${next?.name || 'o próximo'}:`),
          btn('Salvar e ir', async () => {
            const target = editor.pending;
            if (await saveEditor()) openEditor(target);
          }, 'small primary'),
          btn('Descartar e ir', () => {
            const target = editor.pending;
            editor.dirty = false;
            openEditor(target);
          }, 'small'),
          btn('Ficar', () => {
            editor.pending = null;
            paintEditor();
          }, 'small')),
      );
    }
    const p = editor.profile;
    if (!on) kids.push(h('p', { class: 'hint' }, errText('offline')));
    else if (!p) kids.push(h('p', { class: 'hint' }, 'Carregando…'));
    else if (p.error) kids.push(h('p', { class: 'hint' }, errText(p.error)));
    else {
      const form = h('form', { class: 'editor-form', onsubmit: (e) => (e.preventDefault(), saveEditor()) });
      const field = (label, input, hint) => h('label', { class: 'editor-field' }, h('span', { class: 'goal-name' }, label), input, hint ? h('span', { class: 'hint' }, hint) : null);
      const provider = h('select', { name: 'provider' }, ...PROVIDERS.map(([v, t]) => h('option', { value: v, selected: (p.provider || 'claude') === v || null }, t)));
      const command = h('input', { name: 'command', type: 'text', value: p.command || '', placeholder: 'vazio = comando padrão do Mini Office' });
      const cmdField = field('Comando da Outra CLI', command, 'Use {model}, {effort} e {persona_file}.');
      const syncCmd = () => (cmdField.style.display = provider.value === 'custom' ? '' : 'none');
      provider.addEventListener('change', syncCmd);
      syncCmd();
      const ta = h('textarea', { name: 'instructions', rows: 14, maxlength: '20000' });
      ta.value = p.instructions || '';
      const nameInput = h('input', { name: 'name', type: 'text', value: p.name || '', maxlength: '80', required: true });
      const dice = btn('🎲', () => {
        nameInput.value = suggestName(nameInput.value);
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      }, 'small', 'Sugerir outro nome');
      const models = editor.form?.models?.[provider.value] || ['opus', 'sonnet', 'haiku', 'fable'];
      provider.addEventListener('change', () => {
        const dl = form.querySelector('#editor-models');
        if (dl) dl.replaceChildren(...(editor.form?.models?.[provider.value] || []).map((m) => h('option', { value: m })));
      });
      form.append(...[
        looksPanel(),
        isNew && (editor.form?.offices || []).length > 1 ? field('Escritório', h('select', { name: 'cwd' }, ...editor.form.offices.map((o) => h('option', { value: o.cwd, selected: o.cwd === (p.cwd || officeCwd) || null }, o.name)))) : null,
        h('div', { class: 'editor-row' },
          field('Nome', h('span', { class: 'name-pair' }, nameInput, dice)),
          field('Cargo', h('input', { name: 'profession', type: 'text', value: p.profession || '', maxlength: '120' }))),
        h('div', { class: 'editor-row three' },
          field('Ferramenta', provider),
          field('Modelo', h('input', { name: 'model', type: 'text', value: p.model || '', list: 'editor-models', placeholder: 'padrão' })),
          field('Esforço', h('select', { name: 'effort' }, ...EFFORTS.map(([v, t]) => h('option', { value: v, selected: (p.effort || '') === v || null }, t))))),
        cmdField,
        field('Instruções', ta, `${(p.instructions || '').length.toLocaleString('pt-BR')} de 20.000 caracteres`),
        h('datalist', { id: 'editor-models' }, ...models.map((m) => h('option', { value: m }))),
        h('div', { class: 'say-row' },
          h('span', { class: 'hint' }, isNew ? 'Ele entra no escritório e começa a trabalhar assim que for contratado.' : p.office ? `Escritório: ${p.office}.` : ''),
          h('button', { type: 'submit', class: 'primary', disabled: editor.busy || null }, editor.busy ? 'Salvando…' : isNew ? 'Contratar' : editor.dirty ? 'Salvar (Ctrl+S)' : 'Salvo')),
      ].filter(Boolean));
      form.addEventListener('input', (e) => {
        if (e.target === ta) ta.closest('.editor-field').querySelector('.hint').textContent = `${ta.value.length.toLocaleString('pt-BR')} de 20.000 caracteres`;
        if (!editor.dirty) {
          editor.dirty = true;
          const b = form.querySelector('button[type=submit]');
          if (b && !isNew) b.textContent = 'Salvar (Ctrl+S)';
        }
      });
      kids.push(form);
    }
    // Mantém o que estava sendo digitado quando a tela é repintada (só repinta fora da digitação).
    const keep = keepOverride || (editor.dirty && editorEl.querySelector('form') ? readForm() : null);
    editorEl.replaceChildren(h('div', { class: 'editor' }, ...kids));
    if (keep) {
      const f = editorEl.querySelector('form');
      if (f) for (const [k, v] of Object.entries(keep)) if (f.elements[k]) f.elements[k].value = v;
    }
    editorEl.querySelector('.strip-item.on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  // ---------- Entregas ----------
  // O que os agentes entregaram e em que etapa está: sem commit, commit, main, push, site, teste fechado.
  const dlv = { cwd: null, data: null, at: 0, loading: false };
  async function loadDeliveries(force = false) {
    if (!window.central.deliveries || dlv.loading) return;
    if (!force && dlv.cwd === officeCwd && Date.now() - dlv.at < 90000) return;
    dlv.loading = true;
    try {
      const r = await window.central.deliveries(officeCwd, force);
      dlv.cwd = officeCwd;
      dlv.data = r;
      dlv.at = Date.now();
    } finally {
      dlv.loading = false;
    }
    if (tab === 'deliveries' || tab === 'overview') render();
  }

  function stageChips(st, d) {
    // st: { main, pushed, site, tracks: { internal, alpha, production } }
    const chip = (ok, label, title) => h('span', { class: `stage ${ok === true ? 'ok' : ok === false ? 'no' : 'unk'}`, title }, `${ok === true ? '✓' : ok === false ? '·' : '?'} ${label}`);
    const tracks = st.tracks || {};
    const has = (t) => (d?.play?.uploads || []).some((u) => u.track === t && u.known);
    return h('span', { class: 'stages' },
      chip(st.main, 'main', st.main ? 'Está na main' : 'Ainda não está na main'),
      chip(st.pushed, 'push', st.pushed === null ? 'Não deu para conferir o GitHub' : st.pushed ? 'Já está no GitHub' : 'Commit feito no PC, falta o push'),
      chip(st.site, 'site', st.site === null ? 'Sem informação do site (gh)' : st.site ? 'Publicado no site' : 'Ainda não publicado no site'),
      has('internal') ? chip(!!tracks.internal, 'teste interno', tracks.internal ? `versionCode ${tracks.internal.versionCode}` : 'Ainda não foi para o teste interno') : null,
      chip(has('alpha') ? !!tracks.alpha : d?.play ? false : null, 'teste fechado', tracks.alpha ? `versionCode ${tracks.alpha.versionCode}` : d?.play ? 'Ainda não foi para o teste fechado' : 'Sem informação da Play (gh)'),
      has('production') ? chip(!!tracks.production, 'produção', tracks.production ? `versionCode ${tracks.production.versionCode}` : 'Ainda não está na produção') : null,
    );
  }

  function deliveriesView(view) {
    loadDeliveries();
    const d = dlv.cwd === officeCwd ? dlv.data : null;
    const head = section('📦 Entregas', h('span', { class: 'row-actions' }, h('span', { class: 'hint' }, dlv.at && dlv.cwd === officeCwd ? `conferido ${ago(Date.now() - dlv.at)}` : ''), btn(dlv.loading ? 'Conferindo…' : '↻ Conferir agora', () => loadDeliveries(true).then(render), 'small')));
    if (!window.central.deliveries) return view.append(head, h('p', { class: 'hint' }, 'Disponível na Central do PC.'));
    if (!d) return view.append(head, h('p', { class: 'hint' }, 'Conferindo o git e o GitHub…'));
    if (d.error) return view.append(head, h('p', { class: 'hint' }, errText(d.error)));
    if (!d.git) return view.append(head, h('p', { class: 'hint' }, 'A pasta deste escritório não é um repositório git.'));
    const names = new Map((files?.agents || []).map((a) => [a.id, a.name]));
    const T = d.trackNames || {};
    // Resumo das etapas.
    const noCommit = d.worktrees.filter((w) => w.changed);
    const notMain = d.worktrees.filter((w) => !w.main && w.ahead);
    const alpha = (d.play?.tracks || []).find((t) => t.track === 'alpha');
    const prod = (d.play?.tracks || []).find((t) => t.track === 'production');
    const lastAlpha = (d.play?.uploads || []).find((u) => u.track === 'alpha');
    const tiles = h('div', { class: 'tiles' },
      tile('Sem commit', noCommit.length, noCommit.length ? noCommit.map((w) => names.get(w.agentId) || w.branch || 'pasta principal').join(', ') : 'nenhuma pasta com mudança solta'),
      tile('Em ramo, fora da main', notMain.length, notMain.length ? notMain.map((w) => `${w.branch} (${w.ahead})`).join(', ') : 'nada esperando entrar'),
      tile('Commit sem push', d.origin?.known ? d.ahead : '?', d.origin?.known ? (d.ahead ? `${d.ahead} commit(s) na ${d.main} do PC que não estão no GitHub` : 'tudo no GitHub') : 'não deu para conferir o GitHub'),
      tile('Site', d.site?.lastOkAt ? ago(Date.now() - new Date(d.site.lastOkAt).getTime()) : '—', d.site ? (d.site.runs?.[0]?.running ? 'publicando agora…' : 'última publicação no ar') : 'precisa do gh logado no PC'),
      tile('Teste fechado', alpha ? alpha.name : lastAlpha ? `vc ${lastAlpha.versionCode}` : '—', alpha ? `versionCode ${alpha.versionCodes.join(',')} · ${alpha.status}` : d.play ? (lastAlpha ? `enviado ${ago(Date.now() - new Date(lastAlpha.at).getTime())}` : 'nenhum envio encontrado') : 'precisa do gh logado no PC'),
      tile('Produção', prod ? prod.name : '—', prod ? `versionCode ${prod.versionCodes.join(',')} · ${prod.status}` : d.play ? 'nenhuma versão lida' : ''),
    );
    head.append(tiles);
    view.append(head);

    const grid = h('div', { class: 'col' });
    // O que acabou de ser entregue.
    const box = section('🆕 Acabou de ser entregue', h('span', { class: 'hint' }, 'cards em revisar ou concluídos nos últimos 14 dias; o commit é achado pelo id do card na mensagem'));
    if (!d.deliveries.length) box.append(h('p', { class: 'hint' }, 'Nenhum card entregue nos últimos 14 dias.'));
    else {
      const list = h('ul', { class: 'dlv-list' });
      for (const x of d.deliveries.slice(0, 40)) {
        let where;
        if (x.commit) where = h('div', { class: 'dlv-where' }, h('code', { title: x.commit.subject }, x.commit.sha.slice(0, 7)), ' ', stageChips(x.commit, d));
        else if (x.branch) where = h('div', { class: 'dlv-where' }, h('span', { class: 'stage no' }, x.branch.changed ? `entregue sem commit · ${x.branch.changed} arquivo(s) em ${x.branch.branch}` : x.branch.ahead ? `${x.branch.ahead} commit(s) em ${x.branch.branch}, fora da main` : `ramo ${x.branch.branch}`));
        else where = h('div', { class: 'dlv-where' }, h('span', { class: 'stage unk', title: 'Nenhum commit recente cita este card. Pode ser um card sem código (revisão, documento) ou um commit sem o id.' }, 'sem commit ligado'));
        list.append(h('li', {}, face(x.agentId, 'sm'), h('div', { class: 'dlv-main' }, h('div', { class: 'card-title', title: x.title }, x.title), h('div', { class: 'role' }, `${names.get(x.agentId) || '—'} · ${x.state === 'done' ? 'concluído' : 'esperando revisão'}${x.at ? ` · ${ago(Date.now() - new Date(x.at).getTime())}` : ''}`), where)));
      }
      box.append(list);
    }
    grid.append(box);

    // Ramos dos agentes.
    if (d.worktrees.length) {
      const wb = section('🌿 Trabalho nos ramos', h('span', { class: 'hint' }, 'pastas de trabalho (worktrees) com mudança sem commit ou commits fora da main'));
      wb.append(h('ul', { class: 'dlv-list' }, ...d.worktrees.map((w) => h('li', {}, w.agentId ? face(w.agentId, 'sm') : h('span', { class: 'face face-sm face-letter' }, '⎇'), h('div', { class: 'dlv-main' },
        h('div', { class: 'card-title' }, `${w.agentId ? names.get(w.agentId) + ' · ' : ''}${w.branch || '(sem ramo)'}${w.main ? ' (pasta principal)' : ''}`),
        h('div', { class: 'role' }, [w.changed ? `${w.changed} arquivo(s) sem commit` : null, w.ahead ? `${w.ahead} commit(s) fora da ${d.main}` : null, w.last ? `último: ${w.last.subject} (${ago(Date.now() - new Date(w.last.at).getTime())})` : null].filter(Boolean).join(' · ')),
        w.files.length ? h('div', { class: 'hint mono' }, w.files.join('  ')) : null)))));
      grid.append(wb);
    }

    // Commits recentes da main.
    const cb = section(`🧾 Commits na ${d.main}`, h('span', { class: 'hint' }, 'últimos 14 dias'));
    if (!d.commits.length) cb.append(h('p', { class: 'hint' }, 'Nenhum commit nos últimos 14 dias.'));
    else cb.append(h('ul', { class: 'dlv-list' }, ...d.commits.slice(0, 30).map((c) => h('li', {}, h('div', { class: 'dlv-main' }, h('div', { class: 'card-title', title: c.subject }, h('code', {}, c.sha.slice(0, 7)), ' ', c.subject), h('div', { class: 'role' }, `${c.author} · ${ago(Date.now() - new Date(c.at).getTime())}`), c.main !== undefined ? stageChips(c, d) : null)))));
    grid.append(cb);

    if (d.play) {
      const pb = section('▶️ Play', d.play.running ? h('span', { class: 'status s-working' }, 'execução em andamento') : null);
      if (d.play.lastFailure) pb.append(h('p', { class: 'hint bad' }, `A última execução da Play no GitHub falhou (${ago(Date.now() - new Date(d.play.lastFailure.at).getTime())}). Enquanto a Play recusar o acesso, o estado das trilhas não aparece aqui.`), btn('Abrir no GitHub', () => window.central.openExternal(d.play.lastFailure.url), 'small'));
      if (d.play.tracks.length) pb.append(h('ul', { class: 'mini-cards' }, ...d.play.tracks.map((t) => h('li', {}, h('span', { class: 'card-title' }, `${T[t.track] || t.track}: ${t.name}`), h('span', { class: 'hint' }, `versionCode ${t.versionCodes.join(',')} · ${t.status}`)))));
      else pb.append(h('p', { class: 'hint' }, 'Ainda não li o estado das trilhas (aparece depois de uma execução "estado" ou "pacote" no GitHub).'));
      if (d.play.uploads.length) pb.append(h('h3', {}, 'Últimos envios'), h('ul', { class: 'mini-cards' }, ...d.play.uploads.slice(0, 6).map((u) => h('li', {}, h('span', { class: 'card-title' }, `${T[u.track] || u.track} · versionCode ${u.versionCode} · ramo ${u.branch}`), h('span', { class: 'hint' }, ago(Date.now() - new Date(u.at).getTime()))))));
      grid.append(pb);
    }
    view.append(grid);
  }

  // ---------- Conversa nova automática (Clean) ----------
  let cleanBusy = false;
  const cleanCfg = () => ({ ...Clean.DEFAULTS, ...(config.clean || {}) });
  const cleaning = () => new Set(Object.keys(config.cleanState || {}));
  async function runClean() {
    if (window.CENTRAL_PHONE || cleanBusy || !window.central.sessions || Link.status() !== 'on' || !result) return;
    if (!cleanCfg().enabled && !Object.keys(config.cleanState || {}).length) return;
    cleanBusy = true;
    try {
      const sizes = await window.central.sessions();
      const rowsById = new Map((result.rows || []).map((r) => [r.id, r]));
      const team = result.team.map((a) => ({ ...a, runningCard: rowsById.get(a.id)?.runningCard || null }));
      const skip = new Set(Object.entries(config.fallbackState || {}).filter(([, s]) => s.on === 'custom').map(([id]) => id)); // IA gratuita: não mexe na conversa
      const d = Clean.decide({ team, sizes, config: cleanCfg(), state: config.cleanState, done: config.cleanDone, now: Date.now(), skip });
      const done = { ...(config.cleanDone || {}) };
      const log = [...(config.cleanLog || [])];
      for (const x of d.actions) {
        if (x.step === 'ask') {
          const r = await Link.api(`/api/agents/${x.id}/message`, { text: Clean.askText(x.name, x.mb) });
          log.unshift({ at: new Date().toISOString(), text: r.error ? `${x.name}: não deu para pedir o bilhete (${errText(r.error)})` : `${x.name}: conversa com ${x.mb} MB, pedi o bilhete` });
          if (r.error) delete d.state[x.id];
        } else if (x.step === 'restart') {
          done[x.id] = Date.now();
          const stop = await Link.api(`/api/agents/${x.id}/stop`, {});
          await new Promise((ok) => setTimeout(ok, 4000));
          const start = await Link.api(`/api/agents/${x.id}/start`, {});
          if (stop.error || start.error) {
            log.unshift({ at: new Date().toISOString(), text: `${x.name}: não deu para abrir a conversa nova (${errText(stop.error || start.error)})` });
            continue;
          }
          setTimeout(() => Link.api(`/api/agents/${x.id}/message`, { text: Clean.resumeText(x.name) }).catch(() => {}), 12000);
          log.unshift({ at: new Date().toISOString(), text: `${x.name}: conversa nova aberta, continua pelo bilhete` });
        } else if (x.step === 'abort') {
          log.unshift({ at: new Date().toISOString(), text: `${(files?.agents || []).find((a) => a.id === x.id)?.name || x.id}: não respondeu o bilhete; conversa mantida` });
        }
      }
      if (d.actions.length || JSON.stringify(d.state) !== JSON.stringify(config.cleanState || {})) {
        config = await window.central.setConfig({ cleanState: d.state, cleanDone: done, cleanLog: log.slice(0, 30) });
        if (d.actions.some((x) => x.step === 'restart')) setTimeout(refreshLive, 2000);
      }
    } finally {
      cleanBusy = false;
    }
  }
  setInterval(runClean, 60000);

  function cleanBox() {
    const cfg = cleanCfg();
    const box = section('🧹 Conversa nova automática', h('span', { class: `status ${cfg.enabled ? 's-working' : 's-away'}` }, cfg.enabled ? 'ligada' : 'desligada'));
    box.append(h('p', { class: 'hint' }, 'Conversa longa gasta muito token: cada pedido reenvia a conversa inteira. Quando a sessão de um agente passa do tamanho abaixo, a Central pede um bilhete de passagem nas notas, encerra e liga o agente numa conversa nova, e ele continua pelo bilhete. Só com o agente livre e sem card no meio; no máximo uma vez por hora para cada um.'));
    const form = h('form', { class: 'goals-form' });
    if (cfg.enabled && config.autoWhy) box.append(h('p', { class: 'hint warn' }, `⚠ Parado: ${config.autoWhy}${config.autoWhyAt ? ` (desde ${new Date(config.autoWhyAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})` : ''}.`));
    const enabled = h('input', { type: 'checkbox', checked: cfg.enabled || null });
    const mb = h('input', { type: 'number', min: '1', max: '200', step: '1', value: cfg.mb, 'aria-label': 'Tamanho máximo da sessão' });
    form.append(
      h('label', { class: 'check' }, enabled, ' Abrir conversa nova sozinha quando a sessão ficar grande'),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Tamanho máximo da sessão'), h('span', { class: 'goal-input' }, mb, h('span', { class: 'unit' }, 'MB')), h('span', {})),
      h('div', { class: 'say-row' }, h('span', { class: 'hint' }, ''), h('button', { type: 'submit', class: 'primary' }, 'Salvar')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      config = await window.central.setConfig({ clean: { enabled: enabled.checked, mb: Math.max(1, Number(mb.value) || 4) } });
      document.activeElement?.blur();
      toast('Conversa nova automática salva.');
      render();
      runClean();
    });
    box.append(form);
    const log = config.cleanLog || [];
    if (log.length) box.append(h('h3', {}, 'Últimas limpezas'), h('ul', { class: 'mini-cards' }, ...log.slice(0, 8).map((l) => h('li', {}, h('span', { class: 'card-title' }, l.text), h('span', { class: 'hint' }, new Date(l.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }))))));
    return box;
  }

  // ---------- Equipe no automático ----------
  // A dona não é intermediária: liga a coordenadora, entrega o próximo card a quem está livre e
  // cutuca a coordenadora quando alguém fica sem card (Auto).
  let autoBusy2 = 0;
  let autoTick = null;
  let lastTickKey = '';
  let lastTickAt = 0;
  // Riscos com melhoria que a coordenação aplica (uso da conta é da reserva; cards parados a Central já reenvia).
  const AUTO_RISKS = new Set(['backlog', 'throughputDrop', 'leadRise', 'bottleneck', 'busFactor', 'coordinator', 'staleTodo']);
  const autoCfg = () => ({ ...Auto.DEFAULTS, ...(config.auto || {}) });
  async function runAuto() {
    if (window.CENTRAL_PHONE) return;
    if (autoBusy2 && Date.now() - autoBusy2 < 3 * 60000) return; // giro anterior preso há 3 min: segue sem ele
    if (autoBusy2) note0('o giro anterior ficou preso mais de 3 min; segui sem ele');
    // Motivo de não agir fica guardado e aparece no quadro do automático: parado sem explicação ninguém percebe.
    const why = !autoCfg().enabled ? 'desligado' : Link.status() !== 'on' ? `sem conexão com o Mini Office (${Link.status()})` : !liveFresh() ? `sem resposta do Mini Office ${live ? ago(Date.now() - liveAt) : "desde que abriu"}` : !result ? 'sem dados' : '';
    if (why) {
      if (config.autoWhy !== why) config = await window.central.setConfig({ autoWhy: why, autoWhyAt: new Date().toISOString() });
      return;
    }
    if (config.autoWhy) config = await window.central.setConfig({ autoWhy: '', autoWhyAt: new Date().toISOString() });
    const coord = coordinator();
    autoBusy2 = Date.now();
    try {
      const rowsById = new Map((result.rows || []).map((r) => [r.id, r]));
      const rows = result.team.map((a) => ({ ...a, runningCard: rowsById.get(a.id)?.runningCard || null }));
      // Só fica de fora quem acabou de trocar de ferramenta (a sessão está reiniciando); na reserva há mais tempo, trabalha normal.
      const switching = Object.entries(config.fallbackState || {}).filter(([, s]) => Date.now() - (Date.parse(s.at) || 0) < 3 * MIN).map(([id]) => id);
      const skip = new Set([...switching, ...cleaning()]);
      const log = [...(config.autoLog || [])];
      const note = (text) => log.unshift({ at: new Date().toISOString(), text });
      for (const a of result.team.filter((x) => x.running)) {
        const r = await Link.api(`/api/agents/${a.id}`);
        if (r.error) continue;
        // Trabalhando pela tela ("esc to interrupt"): no Codex o Mini Office não marca a atividade e ele parecia livre.
        const lines = Fallback.screenText(r.screen).split('\n').filter((x) => x.trim());
        if (BUSY_SCREEN.test(lines.slice(-12).join('\n'))) screenBusy.set(a.id, Date.now());
        else screenBusy.delete(a.id);
        // Preso: "trabalhando" com a tela igual (fora o relógio) há 5 min (15 se um comando está rodando). A Central destrava sozinha:
        // Esc interrompe e um recado manda retomar do ponto em que parou. No máximo a cada 30 min.
        // Assinatura: só as linhas logo acima do "Working" (recado na fila não conta como avanço).
        const wi = lines.map((x) => /\bWorking \(|esc to interrupt/i.test(x)).lastIndexOf(true);
        const sig = (wi > 0 ? lines.slice(Math.max(0, wi - 8), wi) : lines.slice(-40)).join('\n').replace(/\d+/g, '#');
        const tm = wi >= 0 ? lines[wi].match(/Working \((?:(\d+)h )?(\d+)m/) : null;
        const turnMin = tm ? Number(tm[1] || 0) * 60 + Number(tm[2]) : 0;
        const seenSig = screenSig.get(a.id);
        if (!screenBusy.has(a.id) || !seenSig || seenSig.sig !== sig) screenSig.set(a.id, { sig, at: Date.now() });
        if (screenBusy.has(a.id) && Date.now() - (unstuckAt.get(a.id) || 0) >= 2 * STUCK_MS && (Date.now() - (screenSig.get(a.id)?.at || Date.now()) >= (RUNNING_CMD.test(sig) ? 3 * STUCK_MS : STUCK_MS) || turnMin >= 20)) {
          unstuckAt.set(a.id, Date.now());
          const k = await Link.api(`/api/agents/${a.id}/keys`, { key: 'esc' });
          await new Promise((ok) => setTimeout(ok, 2000));
          const m = k.error ? k : await Link.api(`/api/agents/${a.id}/message`, { text: '[Central] Você ficou muito tempo sem avanço na tela (comando ou espera travada, por exemplo esperando resposta de colega) e a Central interrompeu. Retome agora de onde parou: se um comando travou, rode de outro jeito ou com tempo limite; se estava esperando algo, siga com o que dá e anote o que falta no card. Não espere a dona.' + (a.id === coord?.id ? ' Você coordena: agora trate o Atenção agora até zerar (attention_now e attention_ack) e passe um card para cada pessoa livre. Para pedir algo a um colega use send_task com reply false: esperar a resposta dele é o que te trava.' : '') });
          note(m.error ? `${a.name} preso sem avanço: não deu para destravar (${errText(m.error)})` : `${a.name} estava preso sem avanço${turnMin ? ` (${turnMin} min no mesmo trabalho)` : ''}: interrompi e mandei retomar`);
          screenSig.delete(a.id);
          continue;
        }
        // Aviso que só pede Enter (ex.: o do auto mode na reserva) trava o agente: aperta Enter.
        if (r.menu?.options?.length || !Fallback.noticeOnScreen(r.screen)) continue;
        const k = await Link.api(`/api/agents/${a.id}/keys`, { key: 'enter' });
        note(k.error ? `${a.name} parado num aviso; não deu para apertar Enter (${errText(k.error)})` : `${a.name} estava parado num aviso que só pedia Enter: apertei`);
      }
      for (const r of rows) if (r.running && screenBusy.has(r.id) && !r.menu && r.attention !== 'approval' && r.attention !== 'question') Object.assign(r, { status: 'working', attention: null });
      const d = Auto.decide({ rows, cards: officeCards().filter((c) => c.column !== 'done'), coordinatorId: coord?.id, config: autoCfg(), state: config.autoState, now: Date.now(), skip, attention: attentionItems().filter((x) => coordTools() || x.key !== 'approval'), tools: coordTools(), priority: (c) => LAUNCH.test(c.title || '') });
      if (config.autoMoveErr === 'notFound') d.actions = d.actions.filter((x) => x.kind !== 'move'); // sem mover pela conexão: passar entre colegas fica com a coordenação
      const c0 = rows.find((r) => r.id === coord?.id);
      autoTick = { at: new Date().toISOString(), coord: c0 ? { name: c0.name, status: c0.status, running: c0.running, menu: c0.menu, attention: c0.attention } : null, attention: attentionItems().length, actions: d.actions.map((x) => `${x.kind}:${x.name}`), free: rows.filter((r) => r.running && r.status === 'idle').map((r) => r.name), review: officeCards().filter((c) => c.column !== 'done' && c.run?.state === 'review').length, withFrom: officeCards().filter((c) => c.column !== 'done' && c.from).length, replied: Auto.repliedMessages(officeCards(), (c) => LAUNCH.test(c.title || '')).length };
      for (const x of d.actions) {
        if (x.kind === 'wake') {
          const r = await Link.api(`/api/agents/${x.id}/message`, { text: Auto.wakeText() });
          note(r.error ? `${x.name} estava fora; não deu para ligar (${errText(r.error)})` : `${x.name} estava fora: liguei para a conferência`);
        } else if (x.kind === 'start') {
          const card = officeCards().find((c) => c.id === x.cardId);
          const r = card ? await deliverCard(card) : { error: 'notFound' };
          const who = x.wake ? `${x.name} estava fora com card` : `${x.name} livre`;
          note(r.error ? `${who}: não deu para entregar "${x.title.slice(0, 60)}" (${errText(r.error)})` : `${who}: ${x.wake ? 'chamei e ' : ''}entreguei "${x.title.slice(0, 70)}"`);
        } else if (x.kind === 'move') {
          const m = await Link.api('/api/boards/move', { cwd: officeCwd, id: x.cardId, column: x.id });
          const r = m.error ? m : await Link.api('/api/boards/start', { cwd: officeCwd, id: x.cardId });
          note(r.error ? `${x.name} livre: não deu para passar "${x.title.slice(0, 60)}" da fila de ${x.from} (${errText(r.error)})` : `${x.name} livre: passei "${x.title.slice(0, 70)}" da fila de ${x.from} (mesma função) e entreguei`);
        } else if (x.kind === 'ack') {
          // "Ciente": Esc no campo vazio só tira a marca de "respondeu" no Mini Office; não gasta token.
          const r = await Link.api(`/api/agents/${x.id}/keys`, { key: 'esc' });
          note(r.error ? `${x.name} respondeu: não deu para dar ciente (${errText(r.error)})` : `${x.name} terminou e respondeu (a coordenação já recebeu): dei ciente e saiu do Atenção agora`);
        } else if (x.kind === 'poke') {
          const r = await Link.api(`/api/agents/${x.id}/message`, { text: x.text });
          note(r.error ? `${x.name} parou no meio de "${x.title.slice(0, 60)}": não deu para mandar continuar (${errText(r.error)})` : `${x.name} parou no meio de "${x.title.slice(0, 70)}" sem pergunta: mandei continuar`);
        } else if (x.kind === 'nudge') {
          const r = await Link.api(`/api/agents/${x.id}/message`, { text: x.text });
          note(r.error ? `Não deu para avisar ${x.name} (${errText(r.error)})` : `Avisei ${x.name}: ${x.text.split(/\. Distribua|\n/)[0].replace('[Central] ', '').slice(0, 160)}`);
        }
      }
      // Recados já respondidos saem do quadro (Done): eram a maior parte dos "cards parados".
      const replied = Auto.repliedMessages(officeCards(), (c) => LAUNCH.test(c.title || '')).slice(0, 25);
      let closed = 0;
      let moveErr = '';
      for (const c of replied) {
        const r = await Link.api('/api/boards/move', { cwd: officeCwd, id: c.id, column: 'done' });
        if (r.error) moveErr = String(r.error);
        else closed++;
      }
      if (!closed && replied.length && moveErr && config.autoMoveErr !== moveErr) config = await window.central.setConfig({ autoMoveErr: moveErr });
      // O Mini Office instalado não move card pela conexão (versão antiga): a coordenação move pela ferramenta dela.
      // Uma lista só, com os ids, no máximo a cada 30 min.
      if (!closed && replied.length && moveErr === 'notFound' && coord && Date.now() - (config.repliedAskAt || 0) >= 30 * MIN) {
        const all = Auto.repliedMessages(officeCards(), (c) => LAUNCH.test(c.title || ''));
        const text = `[Central] Limpeza do quadro, rápida e sem análise: ${all.length} recado(s) entre agentes já respondidos estão como "terminou" e contam como cards parados. Mova cada um para Done com move_task (column "done") agora, sem abrir nem revisar (o trabalho de verdade está no card original):\n${all.slice(0, 40).map((c) => `- ${c.id} · ${(c.title || '').slice(0, 60)}`).join('\n')}`;
        const r = await Link.api(`/api/agents/${coord.id}/message`, { text });
        if (!r.error) note(`Quadro: pedi a ${coord.name} para mover ${all.length} recado(s) já respondidos para Done (o Mini Office instalado não deixa a Central mover)`);
        config = await window.central.setConfig({ repliedAskAt: Date.now() });
      }
      if (closed) note(`Quadro: ${closed} recado(s) entre agentes já respondidos foram para Done (o trabalho de verdade continua no card original)`);
      // Melhorias dos riscos, sem esperar ninguém: um card por risco para a coordenação, no máximo a cada 3 dias.
      const improveAt = { ...(config.improveAt || {}) };
      if (coord) {
        for (const r of result.risks || []) {
          if (!AUTO_RISKS.has(r.key) || Date.now() - (improveAt[r.key] || 0) < 3 * 24 * 3600000) continue;
          const t = riskText(r);
          const a = await Link.api('/api/boards/add', { cwd: officeCwd, title: `Melhoria de processo: ${t.title}`.slice(0, 300), details: `${t.why}\n\nO que fazer: ${t.fix}\n\n(Criado sozinho pela Central dos Agentes a partir dos riscos do quadro. Aplique e mova para Done.)`, column: coord.id, start: false });
          if (a.error) continue;
          improveAt[r.key] = Date.now();
          note(`Risco "${t.title.slice(0, 80)}": criei o card de melhoria na coluna de ${coord.name}`);
        }
      }
      if (JSON.stringify(improveAt) !== JSON.stringify(config.improveAt || {})) config = await window.central.setConfig({ improveAt });
      // Resumo de cada giro (diagnóstico): a cada 5 min, ou quando muda.
      const tickKey = JSON.stringify({ ...autoTick, at: 0 });
      if (tickKey !== lastTickKey || Date.now() - lastTickAt > 5 * 60000) {
        lastTickKey = tickKey;
        lastTickAt = Date.now();
        config = await window.central.setConfig({ autoTick });
      }
      if (log.length !== (config.autoLog || []).length || d.actions.length || JSON.stringify(d.state) !== JSON.stringify(config.autoState || {})) {
        config = await window.central.setConfig({ autoState: d.state, autoLog: log.slice(0, 40) });
        if (d.actions.length) setTimeout(refreshLive, 3000);
      }
    } catch (e) {
      // Erro calado deixava o automático parado sem ninguém saber: guarda o motivo e aparece no quadro.
      config = await window.central.setConfig({ autoWhy: `erro: ${String(e?.message || e).slice(0, 160)}`, autoWhyAt: new Date().toISOString() });
    } finally {
      autoBusy2 = 0;
    }
  }
  function note0(text) {
    window.central.setConfig({ autoLog: [{ at: new Date().toISOString(), text }, ...(config.autoLog || [])].slice(0, 40) }).then((c) => (config = c));
  }
  setInterval(runAuto, 60000);

  function autoBox() {
    const cfg = autoCfg();
    const box = section('🤖 Equipe no automático', h('span', { class: `status ${cfg.enabled ? 's-working' : 's-away'}` }, cfg.enabled ? 'ligado' : 'desligado'));
    box.append(h('p', { class: 'hint' }, `Você não precisa ser intermediária. A cada minuto a Central: liga a coordenação se ela estiver fora; entrega o próximo card da coluna a quem está livre (nunca os [espera], [pausado] ou bloqueados) e reenvia os que pararam; e cobra a coordenação${coordinator() ? ` (${coordinator().name})` : ''}, que é quem passa os cards: "Atenção agora" até zerar, cards do lançamento, gente parada sem card, cards prontos para Done e perguntas que ela faria a você. A coordenação é quem você escolher em Metas e alertas, ou o agente com cargo de coordenação ou gestão.`));
    if (cfg.enabled && config.autoWhy) box.append(h('p', { class: 'hint warn' }, `⚠ Parado: ${config.autoWhy}${config.autoWhyAt ? ` (desde ${new Date(config.autoWhyAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})` : ''}.`));
    const enabled = h('input', { type: 'checkbox', checked: cfg.enabled || null });
    enabled.addEventListener('change', async () => {
      config = await window.central.setConfig({ auto: { ...cfg, enabled: enabled.checked } });
      toast(enabled.checked ? 'Equipe no automático.' : 'Automático desligado.');
      render();
      runAuto();
    });
    box.append(h('label', { class: 'check' }, enabled, ' Deixar a equipe andar sozinha'));
    const log = config.autoLog || [];
    if (log.length) box.append(h('h3', {}, 'O que a Central fez'), h('ul', { class: 'mini-cards' }, ...log.slice(0, 10).map((l) => h('li', {}, h('span', { class: 'card-title' }, l.text), h('span', { class: 'hint' }, new Date(l.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }))))));
    return box;
  }

  // ---------- Encaminhar para a coordenação ----------
  // Quem fica "Aguardando você" com uma pergunta comum vai para a coordenadora (Relay).
  let relayBusy = false;
  let relayStartAt = 0;
  const relayCfg = () => ({ ...Relay.DEFAULTS, ...(config.relay || {}) });
  async function runRelay() {
    if (window.CENTRAL_PHONE || relayBusy || !relayCfg().enabled || Link.status() !== 'on' || !result) return;
    const coord = coordinator();
    if (!coord) return;
    relayBusy = true;
    try {
      const now = Date.now();
      const d = Relay.decide({ team: result.team.filter((a) => !cleaning().has(a.id)), coordinatorId: coord.id, config: { ...relayCfg(), approvals: relayCfg().approvals && coordTools() }, state: config.relayState, now, waitingSince: relaySince });
      const log = [...(config.relayLog || [])];
      if (d.startCoordinator && now - relayStartAt > 3 * MIN) {
        relayStartAt = now;
        const r = await Link.api(`/api/agents/${coord.id}/start`, { resume: true });
        log.unshift({ at: new Date().toISOString(), text: r.error ? `Não deu para chamar ${coord.name}: ${errText(r.error)}` : `${coord.name} estava fora; chamei para acompanhar quem espera.` });
      }
      if (d.send.length) {
        const items = [];
        for (const it of d.send) {
          const r = await Link.api(`/api/agents/${it.id}`);
          items.push({ ...it, now, screen: r.error ? '' : r.screen, menu: r.error ? null : r.menu });
        }
        const r = await Link.api(`/api/agents/${coord.id}/message`, { text: Relay.message(items, coord.name, coordTools()) });
        const names = d.send.map((x) => x.name).join(', ');
        log.unshift({ at: new Date().toISOString(), text: r.error ? `Não deu para avisar ${coord.name} (${names}): ${errText(r.error)}` : `${names} → ${coord.name}` });
        if (r.error) for (const it of d.send) delete d.state.sent[it.id]; // tenta de novo no próximo ciclo
      }
      if (d.escalate.length) {
        const msg = `${d.escalate.map((x) => x.name).join(', ')}: ${coord.name} não resolveu em ${relayCfg().escalate} min.`;
        if (config.notify !== false) window.central.notify('Ainda esperando você', msg);
        phonePush('Ainda esperando você', msg, 'esperando');
      }
      config = await window.central.setConfig({ relayState: d.state, relayLog: log.slice(0, 30) });
    } finally {
      relayBusy = false;
    }
  }

  function relayBox() {
    const cfg = relayCfg();
    const coord = coordinator();
    const box = section('🧭 Encaminhar para a coordenação', h('span', { class: `status ${cfg.enabled ? 's-working' : 's-away'}` }, cfg.enabled ? 'ligado' : 'desligado'));
    box.append(h('p', { class: 'hint' }, `Quando um agente fica "Aguardando você" (terminou e respondeu, ou fez uma pergunta), a Central manda o final da tela dele para ${coord ? coord.name : 'quem coordena'}, que repassa o card, responde a dúvida do fluxo ou deixa um resumo para você. Se você deixar, ela também responde os pedidos de permissão (aprova o que é seguro e recusa o que apaga, publica ou sai do projeto). A coordenadora recebe só quando está livre; se estiver fora, a Central chama ela. Quem coordena: o mesmo de "Quem recebe os cards de melhoria", acima.`));
    const form = h('form', { class: 'goals-form' });
    if (cfg.enabled && config.autoWhy) box.append(h('p', { class: 'hint warn' }, `⚠ Parado: ${config.autoWhy}${config.autoWhyAt ? ` (desde ${new Date(config.autoWhyAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})` : ''}.`));
    const enabled = h('input', { type: 'checkbox', checked: cfg.enabled || null });
    const minutes = h('input', { type: 'number', min: '0', max: '120', step: '1', value: cfg.minutes, 'aria-label': 'Minutos esperando' });
    const escalate = h('input', { type: 'number', min: '5', max: '600', step: '5', value: cfg.escalate, 'aria-label': 'Minutos até avisar você' });
    const approvals = h('input', { type: 'checkbox', checked: cfg.approvals || null });
    form.append(
      h('label', { class: 'check' }, enabled, ` Encaminhar para ${coord ? coord.name : 'a coordenação'} quem espera por você`),
      h('label', { class: 'check' }, approvals, ` ${coord ? coord.name : 'A coordenação'} também responde pedidos de permissão (precisa de "npm run coordenacao:codex" ou "npm run coordenacao:claude" uma vez; na reserva gratuita já vem)`),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Encaminhar depois de esperar (0 = assim que chamar)'), h('span', { class: 'goal-input' }, minutes, h('span', { class: 'unit' }, 'min')), h('span', {})),
      h('label', { class: 'goal-field' }, h('span', { class: 'goal-name' }, 'Se ainda estiver esperando, me avisar depois de'), h('span', { class: 'goal-input' }, escalate, h('span', { class: 'unit' }, 'min')), h('span', {})),
      h('div', { class: 'say-row' }, h('span', { class: 'hint' }, coord ? '' : 'Nenhum agente com cargo de coordenação encontrado: escolha um em "Quem recebe os cards de melhoria".'), h('button', { type: 'submit', class: 'primary' }, 'Salvar')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      config = await window.central.setConfig({ relay: { enabled: enabled.checked, approvals: approvals.checked, minutes: Math.max(0, Number(minutes.value) || 0), escalate: Number(escalate.value) || 30 } });
      document.activeElement?.blur();
      toast('Encaminhamento salvo.');
      render();
    });
    box.append(form);
    const log = config.relayLog || [];
    if (log.length) box.append(h('h3', {}, 'Últimos encaminhamentos'), h('ul', { class: 'mini-cards' }, ...log.slice(0, 8).map((l) => h('li', {}, h('span', { class: 'card-title' }, l.text), h('span', { class: 'hint' }, new Date(l.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }))))));
    return box;
  }

  // ---------- Celular (a Central do PC serve o painel para o celular) ----------
  const PHONE_URL = 'https://pequenakokoro-glitch.github.io/central-agentes-celular/';
  let phoneTimer = null;
  function phoneChanged() {
    if (window.CENTRAL_PHONE || typeof PhoneHost === 'undefined' || !PhoneHost.clients()) return;
    clearTimeout(phoneTimer);
    phoneTimer = setTimeout(() => PhoneHost.broadcast('changed'), 800);
  }
  const phoneHandlers = {
    hello: async () => {
      const { phone, ...safe } = config; // o par do celular não volta para o celular
      return { files: files ? { ...files, remote: null } : null, config: safe, live: Link.status() === 'on' };
    },
    api: (path, body) => Link.api(path, body),
    // Entregas (só leitura: git e GitHub). O PC só aceita a pasta de um escritório conhecido.
    deliveries: (cwd, force) => window.central.deliveries(String(cwd || ''), !!force),
    // Atualizar a Central pelo celular: o mesmo do botão daqui (baixa, testa, reinstala e abre de novo).
    update: async (op) => {
      if (!window.central.updateCheck) return { error: 'notAllowed' };
      if (op === 'check') return (await window.central.updateCheck().catch(() => null)) || { error: 'failed' };
      if (updBusy) return { error: 'Já está atualizando.' };
      await checkUpdate();
      if (!upd?.available) return { error: 'Não há versão nova.' };
      startUpdate(); // leva minutos (testes, instalação): o celular não espera; se falhar, o aviso aparece aqui no PC
      return { ok: true };
    },
    push: async (body) => {
      if (body.op === 'test') return window.central.push({ op: 'send', title: 'Central dos Agentes', body: 'Teste: as notificações da Central chegam neste celular. 🎉', tag: 'teste' });
      return window.central.push(body);
    },
    config: async (patch) => {
      config = await window.central.setConfig(patch);
      render();
      phoneChanged();
      const { phone, ...safe } = config;
      return safe;
    },
  };
  function startPhone() {
    if (window.CENTRAL_PHONE || typeof PhoneHost === 'undefined') return;
    if (config.phone?.enabled && config.phone.pair) PhoneHost.start(config.phone.pair, phoneHandlers);
    else PhoneHost.stop();
  }
  async function setPhone(patch) {
    config = await window.central.setConfig({ phone: { ...(config.phone || {}), ...patch } });
    startPhone();
    render();
  }

  function phoneBox() {
    const p = config.phone || {};
    const box = section('📱 Painel no celular', h('span', { class: `status ${p.enabled ? 's-working' : 's-away'}` }, p.enabled ? (PhoneHost.clients() ? `${PhoneHost.clients()} conectado(s)` : 'ligado') : 'desligado'));
    box.append(h('p', { class: 'hint' }, 'O celular mostra este mesmo painel, com os mesmos controles, em qualquer rede (Wi-Fi ou 4G). Os dados vão direto deste PC para o celular, cifrados; só entra quem escaneou este QR code. Funciona enquanto a Central estiver aberta aqui.'));
    if (!p.enabled) {
      box.append(btn('Ligar e mostrar o QR code', () => setPhone({ enabled: true, pair: p.pair || PhoneHost.newPair() }), 'primary'));
      return box;
    }
    const link = `${PHONE_URL}#h=${encodeURIComponent(p.pair.h)}&k=${encodeURIComponent(p.pair.k)}`;
    const img = h('img', { class: 'qr', alt: 'QR code para abrir o painel no celular', width: 220, height: 220 });
    window.central.qr?.(link).then((src) => src && (img.src = src));
    box.append(
      h('div', { class: 'phone-row' }, img, h('ol', { class: 'steps' }, h('li', {}, 'Aponte a câmera do celular para o QR code e abra o link.'), h('li', {}, 'Android (Chrome): menu ⋮ → "Instalar app" ou "Adicionar à tela inicial".'), h('li', {}, 'iPhone (Safari): Compartilhar → "Adicionar à Tela de Início".'), h('li', {}, 'Pronto: abre como um app, já conectado.'))),
      h('div', { class: 'row-actions' }, btn('Copiar link', () => window.central.copy(link).then(() => toast('Link copiado. Não mande em grupo: quem tem o link entra.')), 'small'), btn('Gerar novo código', () => confirm('Gerar um código novo? Quem estiver conectado sai e precisa escanear de novo.') && setPhone({ pair: PhoneHost.newPair() }), 'small'), btn('Desligar', () => setPhone({ enabled: false }), 'small')),
    );
    return box;
  }

  // ---------- Relatório em texto ----------
  function report() {
    const k = result.kpis;
    const office = offices().find((o) => o.cwd === officeCwd)?.name || '';
    const lines = [
      `# Central dos Agentes · ${office} · ${new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`,
      `Período: ${periodName()}`,
      '',
      `- Concluídos: ${k.done} (antes: ${k.donePrev}) · ${num(k.perDay, 1)}/dia`,
      `- Tempo até concluir (mediana): ${dur(k.leadMs)}`,
      `- Abertos: ${k.open} (${k.todo} em A fazer, ${k.inAgents} com agentes)`,
      `- Esperando você: ${k.waiting} · trabalhando: ${k.working}/${k.team}`,
      `- Horas: ${dur(k.workedMs)} · tokens hoje: ${tok(k.tokensToday)}`,
      '',
      '## Atenção agora',
      ...(result.attention.length ? result.attention.map((a) => `- ${attentionText(a)}`) : ['- nada']),
      '',
      '## Riscos',
      ...(result.risks.length ? result.risks.map((r) => `- ${riskText(r).title} → ${riskText(r).fix}`) : ['- nenhum']),
      '',
      '## Sugestões',
      ...result.insights.map((i) => `- ${insightText(i).title} → ${insightText(i).fix}`),
      '',
      '## Lacunas',
      ...(result.gaps.length ? result.gaps.map((g) => `- ${gapText(g).title}`) : ['- nenhuma']),
      '',
      '## Agentes',
      ...result.rows.map((r) => `- ${r.name} (${STATUS[r.status]}): ${r.done} concluídos, ${r.open} na coluna, ${dur(r.leadMs)}/card`),
    ];
    if (result.goals.length) lines.push('', '## Metas', ...result.goals.map((g) => `- ${g.ok ? '✓' : '✗'} ${GOALS[g.key].label}: ${fmtGoal(g, g.value)} (meta ${fmtGoal(g, g.target)})`));
    return lines.join('\n');
  }

  function switchTab(next) {
    tab = next;
    $('#view').scrollTop = 0;
    render();
  }

  // ---------- Início ----------
  document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  document.querySelectorAll('.period button').forEach((b) =>
    b.addEventListener('click', () => {
      days = Number(b.dataset.days);
      window.central.setConfig({ days });
      render();
    }),
  );
  $('#office').addEventListener('change', (e) => {
    officeCwd = e.target.value;
    window.central.setConfig({ office: officeCwd });
    tokens.at = 0;
    render();
    refreshTokens(true);
  });
  // ---------- Atualização da Central (um clique) ----------
  let upd = null;
  let updBusy = false;
  async function checkUpdate() {
    if (!window.central.updateCheck || updBusy) return;
    upd = await window.central.updateCheck().catch(() => null);
    const b = $('#update');
    if (!b) return;
    b.classList.toggle('hidden', !upd?.available);
    if (upd?.available && !updBusy) {
      b.textContent = `⬆ Nova versão: atualizar (${upd.log.length})`;
      b.title = `Um clique baixa, testa, instala e abre de novo.\n\nNovidades:\n${upd.log.map((l) => `• ${l.replace(/^\w+ /, '')}`).join('\n')}`;
    }
  }
  if (window.central.updateCheck) {
    setTimeout(checkUpdate, 15000);
    setInterval(checkUpdate, 5 * MIN);
    window.central.onUpdateStep?.((step) => {
      $('#update').textContent = `⏳ ${step}…`;
    });
    $('#update').addEventListener('click', () => {
      if (!updBusy && upd?.available) startUpdate();
    });
  }
  // No PC aplica aqui; no celular pede ao PC (a conexão cai enquanto a Central do PC reinstala e volta sozinha).
  async function startUpdate() {
    updBusy = true;
    const b = $('#update');
    if (b) b.disabled = true;
    if (b && window.CENTRAL_PHONE) b.textContent = '⏳ Atualizando no PC…';
    const r = (await window.central.updateApply()) || { error: 'failed' };
    if (r.ok) {
      if (b) b.textContent = window.CENTRAL_PHONE ? '✔️ O PC está reinstalando: volta em 1 a 2 min' : '✔️ Reinstalando: a Central fecha e abre de novo';
      if (window.CENTRAL_PHONE) setTimeout(() => location.reload(), 120000);
      return r;
    }
    updBusy = false;
    if (b) {
      b.disabled = false;
      b.textContent = '⬆ Tentar atualizar de novo';
    }
    toast(r.step ? `A atualização parou em "${r.step}": ${r.error}. Nada mudou no app instalado. Detalhes em ${r.logFile}.` : `Não deu para atualizar: ${r.error}`, true);
    return r;
  }

  $('#reload').addEventListener('click', async () => {
    await readFiles();
    await refreshLive();
    refreshTokens(true);
    toast('Dados atualizados.');
  });
  $('#copy').addEventListener('click', async () => {
    if (!result) return;
    await window.central.copy(report());
    toast('Relatório copiado.');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawerId) closeDrawer();
  });

  // Ferramentas de equipe de quem está na reserva (bin/mcp-equipe.js -> ponte -> aqui).
  const teamTools = Team.create({ api: (p, b) => Link.api(p, b), files: () => files, getConfig: () => config, setConfig: async (patch) => (config = await window.central.setConfig(patch)), attention: () => attentionItems(), ack: (x) => ackAttention(x) });
  window.central.onBridge?.((payload) => (Link.status() === 'on' ? teamTools.call(payload) : Promise.resolve({ error: errText('offline') })));
  window.central.paths?.().then((p) => (paths = p));

  Avatars.onReady(() => (render(), paintEditor()));
  Link.on('status', (s) => {
    if (s === 'on') {
      Avatars.load((p, b) => Link.api(p, b)).catch(() => {});
      refreshLive();
      refreshTokens(true);
    } else render();
  });
  // O Mini Office avisa quando algo muda nos agentes ou no quadro.
  let liveTimer = null;
  Link.on('event', (event) => {
    if (event !== 'agents' && event !== 'boards' && event !== 'board') return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(refreshLive, 300);
  });
  window.central.onChanged(async () => {
    if (window.CENTRAL_PHONE) config = (await window.central.config()) || {};
    await readFiles();
    if (window.CENTRAL_PHONE) refreshLive();
    else phoneChanged();
  });
  document.addEventListener('visibilitychange', () => !document.hidden && paintBadge());
  setInterval(refreshLive, 20000);
  setInterval(() => refreshTokens(), 60000);
  setInterval(render, 60000);

  (async () => {
    config = (await window.central.config()) || {};
    if ([1, 7, 30].includes(config.days)) days = config.days;
    await readFiles();
    startPhone();
  })();
})();
