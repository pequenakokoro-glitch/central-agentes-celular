// Central dos Agentes: as contas, sem tela.
// Recebe o quadro, a equipe, o relógio de ponto, o consumo e os PRs e devolve KPIs, a linha de cada
// agente, o que pede atenção agora, os riscos e as sugestões de processo. Os textos saem como chave
// do i18n + variáveis, para a tela traduzir. Roda no renderer (global Metrics) e no Node (testes).

const Metrics = (() => {
  const MIN = 60000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  // Limiares. Ficam juntos para quem quiser calibrar.
  const LIMITS = {
    staleTodoDays: 7, // card em "A fazer" há mais tempo que isso
    oldTodoDays: 3,
    longRunHours: 2, // card "trabalhando" há mais tempo que isso
    reviewWaitHours: 1, // card terminado esperando revisão
    stuckHolderShare: 0.4, // um agente com essa fatia dos cards abertos em colunas de agente
    stuckHolderMin: 5,
    busFactorShare: 0.5, // um agente fez essa fatia das entregas
    busFactorMin: 8,
    coordinatorShare: 0.6, // essa fatia dos cards veio de uma pessoa só
    coordinatorMin: 15,
    backlogGrowth: 1.25, // criados / concluídos na semana
    backlogGrowthMin: 5,
    throughputDrop: 0.6, // entregas no período / período anterior
    throughputMin: 5,
    leadRise: 1.5,
    idleTeamDays: 14,
    outlierFactor: 2,
    reworkShare: 0.15,
    reworkMin: 6,
    usageWarn: 75,
    usageCritical: 90,
  };

  // Títulos que costumam indicar retrabalho. Pt, en e es.
  const REWORK = /\b(corre[cç](?:[aã]o|[oõ]es)|corrigir|refazer|refa[cç]a|de novo|voltou|retrabalho|reabr\w*|fix|rework|redo|revert\w*|correcci[oó]n|rehacer)\b/i;

  const time = (iso) => (iso ? new Date(iso).getTime() : NaN);
  const finite = (n) => Number.isFinite(n);

  function median(values) {
    const list = values.filter(finite).sort((a, b) => a - b);
    if (!list.length) return null;
    const mid = Math.floor(list.length / 2);
    return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
  }

  function startOfDay(ms) {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  const dayKey = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  // Período: "hoje" começa à meia-noite; 7 e 30 dias contam a partir de agora.
  function range(now, days) {
    const from = days <= 1 ? startOfDay(now) : now - days * DAY;
    const span = now - from;
    return { from, to: now, prevFrom: from - span, prevTo: from };
  }

  const inRange = (ms, from, to) => finite(ms) && ms >= from && ms < to + 1;

  function workedBetween(clock, id, from, to) {
    let total = 0;
    for (const [day, map] of Object.entries(clock || {})) {
      const ms = new Date(`${day}T12:00:00`).getTime();
      if (ms >= startOfDay(from) && ms <= to && map) total += id ? map[id] || 0 : Object.values(map).reduce((n, v) => n + (v || 0), 0);
    }
    return total;
  }

  const pct = (part, whole) => (whole ? part / whole : 0);

  function compute(input) {
    const now = input.now ?? Date.now();
    const days = input.days || 7;
    const cards = (input.cards || []).filter(Boolean);
    const team = input.agents || [];
    const clock = input.clock || {};
    const tokensToday = input.tokensToday || new Map();
    const tokensWeek = input.tokensWeek || new Map();
    const prs = input.prs || [];
    const accounts = input.accounts || {};
    const L = { ...LIMITS, ...(input.limits || {}) };
    const r = range(now, days);
    const ids = new Set(team.map((a) => a.id));
    const nameOf = new Map(team.map((a) => [a.id, a.name]));

    const done = cards.filter((c) => c.column === 'done' && finite(time(c.doneAt)));
    const open = cards.filter((c) => c.column !== 'done');
    const doneNow = done.filter((c) => inRange(time(c.doneAt), r.from, r.to));
    const donePrev = done.filter((c) => inRange(time(c.doneAt), r.prevFrom, r.prevTo - 1));
    const createdNow = cards.filter((c) => inRange(time(c.createdAt), r.from, r.to));
    const lead = (c) => time(c.doneAt) - time(c.createdAt);
    const leadNow = median(doneNow.map(lead));
    const leadPrev = median(donePrev.map(lead));
    const todo = open.filter((c) => c.column === 'todo' || (!ids.has(c.column) && c.column !== 'me'));
    const mine = open.filter((c) => c.column === 'me');
    const inAgents = open.filter((c) => ids.has(c.column));
    const oldestTodo = todo.reduce((min, c) => Math.min(min, time(c.createdAt) || Infinity), Infinity);
    const workedNow = workedBetween(clock, null, r.from, r.to);
    const spanDays = Math.max(1, (r.to - r.from) / DAY);
    const tokensTodayTotal = [...tokensToday.values()].reduce((n, v) => n + (v || 0), 0);
    const tokensWeekTotal = [...tokensWeek.values()].reduce((n, v) => n + (v || 0), 0);
    const waiting = team.filter((a) => a.running && (a.attention === 'approval' || a.attention === 'question' || a.attention === 'reply'));

    const kpis = {
      done: doneNow.length,
      donePrev: donePrev.length,
      perDay: doneNow.length / spanDays,
      created: createdNow.length,
      leadMs: leadNow,
      leadPrevMs: leadPrev,
      open: open.length,
      todo: todo.length,
      inAgents: inAgents.length,
      mine: mine.length,
      oldestTodoMs: finite(oldestTodo) ? now - oldestTodo : null,
      workedMs: workedNow,
      tokensToday: tokensTodayTotal,
      tokensWeek: tokensWeekTotal,
      tokensPerCard: null, // tokens dos 7 dias / cards dos 7 dias (abaixo)
      working: team.filter((a) => a.status === 'working').length,
      running: team.filter((a) => a.running).length,
      team: team.length,
      waiting: waiting.length,
      stuck: team.filter((a) => a.running && a.stuck).length,
      activeAgents: new Set(doneNow.map((c) => c.doneBy).filter((id) => ids.has(id))).size,
    };

    // ---------- Linha de cada agente ----------
    const week = now - 7 * DAY;
    const rows = team.map((a) => {
      const theirs = open.filter((c) => c.column === a.id);
      const did = doneNow.filter((c) => c.doneBy === a.id);
      const didPrev = donePrev.filter((c) => c.doneBy === a.id);
      const didWeek = done.filter((c) => c.doneBy === a.id && time(c.doneAt) >= week).length;
      const last = done.filter((c) => c.doneBy === a.id).reduce((max, c) => Math.max(max, time(c.doneAt)), -Infinity);
      const tw = tokensWeek.get(a.id) || 0;
      return {
        id: a.id,
        name: a.name,
        profession: a.profession || '',
        model: a.model || '',
        provider: a.provider || '',
        doing: a.doing || '',
        status: a.status,
        running: !!a.running,
        attention: a.attention || null,
        stuck: a.stuck || null,
        open: theirs.length,
        // Próximo card a fazer: o que nunca começou ou parou no meio. "Terminou" (review) já foi feito: é da coordenação.
        nextCard: theirs.find((c) => !c.run || c.run.state === 'stopped') || null,
        todoCount: theirs.filter((c) => !c.run || c.run.state === 'stopped').length,
        runningCard: theirs.find((c) => c.run && (c.run.state === 'running' || c.run.state === 'queued' || c.run.state === 'waiting')) || null,
        done: did.length,
        donePrev: didPrev.length,
        share: pct(did.length, doneNow.length),
        leadMs: median(did.map(lead)),
        workedMs: workedBetween(clock, a.id, r.from, r.to),
        workedTodayMs: clock[dayKey(now)]?.[a.id] || 0,
        tokensToday: tokensToday.get(a.id) || 0,
        tokensWeek: tw,
        tokensPerCard: didWeek ? Math.round(tw / didWeek) : null,
        lastDoneMs: finite(last) ? now - last : null,
      };
    });

    // ---------- Atenção agora ----------
    const attention = [];
    const push = (list, item) => list.push(item);
    for (const a of team) {
      if (!a.running) continue;
      if (a.attention === 'approval') push(attention, { level: 'high', key: 'approval', vars: { name: a.name }, agentId: a.id, action: 'approve' });
      else if (a.attention === 'question') push(attention, { level: 'high', key: 'question', vars: { name: a.name }, agentId: a.id, action: 'open' });
      else if (a.attention === 'reply') push(attention, { level: 'medium', key: 'reply', vars: { name: a.name }, agentId: a.id, action: 'open' });
      if (a.stuck) push(attention, { level: 'high', key: 'stuck', vars: { name: a.name }, agentId: a.id, action: 'open' });
    }
    for (const pr of prs) if (pr.checks === 'failing') push(attention, { level: 'high', key: 'prFailing', vars: { n: pr.number, title: pr.title }, url: pr.url, action: 'link' });
    for (const c of inAgents) {
      const state = c.run?.state;
      const at = time(c.run?.at);
      const name = nameOf.get(c.column);
      if (state === 'stopped') push(attention, { level: 'medium', key: 'cardStopped', vars: { name, title: c.title }, agentId: c.column, cardId: c.id, action: 'start' });
      else if (state === 'review' && now - at >= L.reviewWaitHours * HOUR) push(attention, { level: 'medium', key: 'cardReview', vars: { name, title: c.title, ago: now - at }, agentId: c.column, cardId: c.id, action: 'board' });
      else if (state === 'running' && now - at >= L.longRunHours * HOUR) push(attention, { level: 'medium', key: 'cardLong', vars: { name, title: c.title, ago: now - at }, agentId: c.column, cardId: c.id, action: 'open' });
    }
    for (const row of rows) {
      if (!row.open || row.runningCard || !row.nextCard) continue;
      if (row.running && row.status === 'idle') push(attention, { level: 'medium', key: 'idleWithCards', vars: { name: row.name, n: row.todoCount }, agentId: row.id, cardId: row.nextCard.id, action: 'start' });
      else if (!row.running) push(attention, { level: 'low', key: 'awayWithCards', vars: { name: row.name, n: row.todoCount }, agentId: row.id, cardId: row.nextCard.id, action: 'start' });
    }
    if (mine.length) push(attention, { level: 'medium', key: 'mine', vars: { n: mine.length }, action: 'board' });
    const oldTodo = todo.filter((c) => now - time(c.createdAt) >= L.oldTodoDays * DAY);
    if (oldTodo.length) push(attention, { level: 'low', key: 'oldTodo', vars: { n: oldTodo.length, days: L.oldTodoDays }, action: 'board' });
    const order = { high: 0, medium: 1, low: 2 };
    attention.sort((a, b) => order[a.level] - order[b.level]);

    // ---------- Riscos ----------
    const risks = [];
    for (const [account, info] of Object.entries(accounts)) {
      for (const [win, w] of Object.entries(info?.windows || {})) {
        if (!w || !finite(w.percent) || (w.resetsAt && w.resetsAt <= now)) continue;
        const p = Math.round(w.percent);
        if (p >= L.usageWarn) {
          risks.push({ level: p >= L.usageCritical ? 'high' : 'medium', key: 'usage', vars: { account: info.label || ({ '.claude': 'Claude', '.codex': 'Codex' })[account] || info.email || account, window: win, percent: p, resetsAt: w.resetsAt || null } });
        }
      }
    }
    const createdWeek = cards.filter((c) => time(c.createdAt) >= week).length;
    const doneWeek = done.filter((c) => time(c.doneAt) >= week).length;
    kpis.tokensPerCard = doneWeek && tokensWeekTotal ? Math.round(tokensWeekTotal / doneWeek) : null;
    if (createdWeek - doneWeek >= L.backlogGrowthMin && createdWeek >= doneWeek * L.backlogGrowth) {
      risks.push({ level: 'medium', key: 'backlog', vars: { created: createdWeek, done: doneWeek } });
    }
    if (kpis.donePrev >= L.throughputMin && kpis.done < kpis.donePrev * L.throughputDrop) {
      risks.push({ level: 'medium', key: 'throughputDrop', vars: { now: kpis.done, prev: kpis.donePrev } });
    }
    if (leadNow && leadPrev && doneNow.length >= 3 && leadNow >= leadPrev * L.leadRise) {
      risks.push({ level: 'low', key: 'leadRise', vars: { now: leadNow, prev: leadPrev } });
    }
    const holder = rows.slice().sort((a, b) => b.open - a.open)[0];
    if (holder && holder.open >= L.stuckHolderMin && holder.open >= inAgents.length * L.stuckHolderShare) {
      risks.push({ level: 'medium', key: 'bottleneck', vars: { name: holder.name, n: holder.open, share: Math.round(pct(holder.open, inAgents.length) * 100) }, agentId: holder.id });
    }
    const star = rows.slice().sort((a, b) => b.done - a.done)[0];
    if (star && doneNow.length >= L.busFactorMin && star.share >= L.busFactorShare) {
      risks.push({ level: 'low', key: 'busFactor', vars: { name: star.name, share: Math.round(star.share * 100) }, agentId: star.id });
    }
    const recent = cards.filter((c) => time(c.createdAt) >= now - 30 * DAY);
    const byFrom = new Map();
    for (const c of recent) if (c.from) byFrom.set(c.from, (byFrom.get(c.from) || 0) + 1);
    const [topFrom, topFromN] = [...byFrom].sort((a, b) => b[1] - a[1])[0] || [];
    // Quem coordena criar a maior parte dos cards é o trabalho dela, não risco.
    if (topFrom && topFrom !== input.coordinatorName && recent.length >= L.coordinatorMin && topFromN >= recent.length * L.coordinatorShare) {
      risks.push({ level: 'low', key: 'coordinator', vars: { name: topFrom, share: Math.round(pct(topFromN, recent.length) * 100) } });
    }
    const stale = todo.filter((c) => now - time(c.createdAt) >= L.staleTodoDays * DAY);
    if (stale.length) risks.push({ level: stale.length >= 10 ? 'medium' : 'low', key: 'staleTodo', vars: { n: stale.length, days: L.staleTodoDays } });
    const stuckRuns = inAgents.filter((c) => c.run?.state === 'stopped').length;
    if (stuckRuns >= 3) risks.push({ level: 'medium', key: 'stoppedRuns', vars: { n: stuckRuns } });
    risks.sort((a, b) => order[a.level] - order[b.level]);

    // ---------- Sugestões de processo ----------
    const insights = [];
    const idleSince = now - L.idleTeamDays * DAY;
    const idle = rows.filter((row) => {
      const recentDone = done.some((c) => c.doneBy === row.id && time(c.doneAt) >= idleSince);
      return !recentDone && !row.open && !row.running && workedBetween(clock, row.id, idleSince, now) < 15 * MIN;
    });
    if (idle.length) insights.push({ key: 'idleTeam', vars: { n: idle.length, names: idle.map((x) => x.name).join(', '), days: L.idleTeamDays } });

    const perCard = rows.filter((x) => x.tokensPerCard);
    const perCardMedian = median(perCard.map((x) => x.tokensPerCard));
    for (const x of perCard) {
      if (perCard.length >= 3 && x.tokensPerCard >= perCardMedian * L.outlierFactor && x.tokensWeek > 200000) {
        insights.push({ key: 'tokenHeavy', vars: { name: x.name, tokens: x.tokensPerCard, factor: Math.round((x.tokensPerCard / perCardMedian) * 10) / 10 }, agentId: x.id });
      }
    }
    const leads = rows.filter((x) => x.leadMs && x.done >= 2);
    const leadMedian = median(leads.map((x) => x.leadMs));
    // Uma sugestão só, com todos os lentos (antes era uma por agente e enchia a lista).
    const slow = leads.length >= 3 ? leads.filter((x) => x.leadMs >= leadMedian * L.outlierFactor && x.leadMs >= HOUR).sort((a, b) => b.leadMs - a.leadMs) : [];
    if (slow.length) insights.push({ key: 'slowLead', vars: { people: slow.map((x) => ({ name: x.name, lead: x.leadMs })), name: slow[0].name, lead: slow[0].leadMs, team: leadMedian }, agentId: slow.length === 1 ? slow[0].id : undefined });
    const loads = rows.filter((x) => x.done > 0).map((x) => x.done);
    if (loads.length >= 4) {
      const top = Math.max(...loads);
      const mid = median(loads);
      const busiest = rows.find((x) => x.done === top);
      if (mid && top >= mid * 3 && top >= 6) insights.push({ key: 'imbalance', vars: { name: busiest.name, n: top, median: Math.round(mid) }, agentId: busiest.id });
    }
    const reworkPool = done.filter((c) => time(c.doneAt) >= now - 30 * DAY);
    const rework = reworkPool.filter((c) => REWORK.test(c.title || ''));
    if (rework.length >= L.reworkMin && rework.length >= reworkPool.length * L.reworkShare) {
      insights.push({ key: 'rework', vars: { n: rework.length, share: Math.round(pct(rework.length, reworkPool.length) * 100) } });
    }
    const reviews = inAgents.filter((c) => c.run?.state === 'review');
    if (reviews.length >= 3) insights.push({ key: 'reviewPile', vars: { n: reviews.length } });
    if (kpis.waiting >= 2) insights.push({ key: 'approvals', vars: { n: kpis.waiting } });
    const hours = new Array(24).fill(0);
    for (const c of reworkPool) hours[new Date(time(c.doneAt)).getHours()]++;
    const peak = hours.indexOf(Math.max(...hours));
    if (reworkPool.length >= 20) {
      const window2 = hours[peak] + hours[(peak + 1) % 24];
      insights.push({ key: 'peak', vars: { from: peak, to: (peak + 2) % 24, share: Math.round(pct(window2, reworkPool.length) * 100) } });
    }
    const quick = doneNow.filter((c) => lead(c) < 10 * MIN).length;
    if (doneNow.length >= 15 && quick >= doneNow.length * 0.5) {
      insights.push({ key: 'tinyCards', vars: { share: Math.round(pct(quick, doneNow.length) * 100) } });
    }
    if (!insights.length) insights.push({ key: 'allGood', vars: {} });

    // ---------- Série dos últimos 14 dias ----------
    const series = [];
    const first = startOfDay(now) - 13 * DAY;
    for (let i = 0; i < 14; i++) {
      const from = first + i * DAY;
      const to = from + DAY - 1;
      const key = dayKey(from);
      series.push({
        day: key,
        done: done.filter((c) => inRange(time(c.doneAt), from, to)).length,
        created: cards.filter((c) => inRange(time(c.createdAt), from, to)).length,
        workedMs: Object.values(clock[key] || {}).reduce((n, v) => n + (v || 0), 0),
      });
    }

    // ---------- Lacunas (o que falta para o time e para os números serem confiáveis) ----------
    const gaps = [];
    const noRole = team.filter((a) => !String(a.profession || '').trim());
    if (noRole.length) gaps.push({ key: 'noRole', vars: { n: noRole.length, total: team.length, names: noRole.map((a) => a.name).join(', ') } });
    const activeIds = new Set(done.filter((c) => time(c.doneAt) >= week).map((c) => c.doneBy).filter((id) => ids.has(id)));
    const clocked = new Set();
    for (const [day, map] of Object.entries(clock)) if (new Date(`${day}T12:00:00`).getTime() >= week) for (const id of Object.keys(map || {})) clocked.add(id);
    const unclocked = [...activeIds].filter((id) => !clocked.has(id));
    if (activeIds.size && unclocked.length) {
      gaps.push({ key: 'noClock', vars: { n: unclocked.length, total: activeIds.size, names: unclocked.map((id) => nameOf.get(id)).join(', ') } });
    }
    const orphan = done.filter((c) => time(c.doneAt) >= now - 30 * DAY && !ids.has(c.doneBy));
    if (orphan.length >= 5) gaps.push({ key: 'noAuthor', vars: { n: orphan.length } });
    const noDetails = open.filter((c) => !c.hasDetails && ids.has(c.column));
    if (noDetails.length >= 3) gaps.push({ key: 'noDetails', vars: { n: noDetails.length } });
    if (input.live === false) gaps.push({ key: 'offline', vars: {} });
    const goals = input.goals || {};
    if (!Object.values(goals).some((v) => v !== null && v !== undefined && v !== '')) gaps.push({ key: 'noGoals', vars: {} });

    // ---------- Metas ----------
    const g = (k) => (goals[k] === '' || goals[k] === null || goals[k] === undefined ? null : Number(goals[k]));
    const goalRows = [];
    const addGoal = (key, value, target, ok, fmt) => target !== null && finite(target) && goalRows.push({ key, value, target, ok, fmt });
    const perDay7 = doneWeek / 7;
    addGoal('minDonePerDay', Math.round(perDay7 * 10) / 10, g('minDonePerDay'), perDay7 >= g('minDonePerDay'), 'n');
    addGoal('maxTokensDay', tokensTodayTotal, g('maxTokensDay'), tokensTodayTotal <= g('maxTokensDay'), 'tokens');
    addGoal('maxTodo', todo.length, g('maxTodo'), todo.length <= g('maxTodo'), 'n');
    const lead7 = median(done.filter((c) => time(c.doneAt) >= week).map(lead));
    if (lead7 !== null) addGoal('maxLeadHours', lead7, g('maxLeadHours') === null ? null : g('maxLeadHours') * HOUR, lead7 <= g('maxLeadHours') * HOUR, 'ms');
    const since = input.waitingSince || new Map();
    const longestWait = waiting.reduce((max, a) => Math.max(max, since.get(a.id) ? now - since.get(a.id) : 0), 0);
    addGoal('maxWaitMin', longestWait, g('maxWaitMin') === null ? null : g('maxWaitMin') * MIN, longestWait <= g('maxWaitMin') * MIN, 'ms');
    let usageTop = 0;
    for (const info of Object.values(accounts)) for (const w of Object.values(info?.windows || {})) if (w && finite(w.percent) && !(w.resetsAt && w.resetsAt <= now)) usageTop = Math.max(usageTop, Math.round(w.percent));
    addGoal('maxUsage', usageTop, g('maxUsage'), usageTop <= g('maxUsage'), 'pct');
    const idleMax = g('maxIdleWithCards');
    const idleWithCards = rows.filter((x) => x.open && !x.runningCard && x.nextCard && (!x.running || x.status === 'idle')).length;
    addGoal('maxIdleWithCards', idleWithCards, idleMax, idleWithCards <= idleMax, 'n');

    return { now, days, range: r, kpis, rows, attention, risks, insights, gaps, goals: goalRows, series };
  }

  return { compute, median, LIMITS, REWORK, range };
})();

if (typeof module !== 'undefined') module.exports = Metrics;
