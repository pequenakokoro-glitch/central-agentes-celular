// Ferramentas de equipe para quem está na reserva gratuita: as mesmas do Mini Office (list_agents,
// send_task, add_task, list_tasks, update_task, move_task, delete_task, read_notes, edit_notes,
// set_current_task), feitas pela porta do celular. Também devolve a resposta do colega para quem
// passou a tarefa (send_task com reply), como o Mini Office faz: "[Mini Office reply] ...".
'use strict';

const Team = (() => {
  const REPLY_MARK = '[Mini Office reply]';

  // Quem faz o papel de coordenação, pelo cargo: coordenação primeiro, depois gestão, depois
  // liderança. "Product Manager" ou "gerente de produto" não contam (são produto, não coordenação).
  const COORD_RANK = [/coorden|coordinat/i, /\bgest(ão|ao|or|ora)\b|\bscrum|\bkanban|project manager|gerente de projeto|team ?lead|tech ?lead|\blíder|\blider|\blead\b/i, /\bgerente\b(?!.*produto)|\bmanager\b/i];
  function pickCoordinator(agents) {
    const list = (agents || []).filter((a) => !/produto|product/i.test(a.profession || '') || /coorden|coordinat/i.test(a.profession || ''));
    for (const re of COORD_RANK) {
      const hit = list.find((a) => re.test(a.profession || ''));
      if (hit) return hit;
    }
    return null;
  }

  function create({ api, files, getConfig, setConfig, attention = () => [], ack = async () => ({ error: 'unavailable' }) }) {
    const agents = () => files()?.agents || [];
    const byId = (id) => agents().find((a) => a.id === id) || null;

    function who(agent) {
      // A própria dona do app, pela ponte local (com o token): ações da Central em nome dela.
      if (agent?.id === 'dona') return { id: 'dona', name: files()?.me?.name || 'Dona do app', cwd: agent.cwd || getConfig().office || agents()[0]?.cwd || '' };
      if (agent?.id && byId(agent.id)) return byId(agent.id);
      const named = agents().filter((a) => a.name === agent?.name);
      return named[0] || null;
    }

    // Quem coordena: o escolhido na Central ou o cargo com "coordena…" na mesma pasta.
    function isCoordinator(me) {
      const chosen = getConfig().coordinator;
      if (chosen) return chosen === me.id;
      const same = agents().filter((a) => a.cwd === me.cwd);
      const coord = pickCoordinator(same);
      return !!coord && coord.id === me.id;
    }

    async function boardOf(cwd) {
      const r = await api('/api/boards');
      if (r.error) throw new Error(r.error);
      return r.offices.find((o) => o.cwd === cwd) || { cwd, columns: [], cards: [] };
    }

    const ok = (text) => ({ text });
    const fail = (text) => ({ error: text });
    const firstLine = (text) => String(text).split('\n').find((l) => l.trim())?.trim().slice(0, 140) || 'Tarefa';

    const tools = {
      async list_agents(me) {
        const state = await api('/api/state');
        if (state.error) return fail(state.error);
        const list = (state.agents || [])
          .filter((a) => a.id !== me.id)
          .map((a) => ({
            id: a.id,
            name: a.name,
            profession: a.profession || byId(a.id)?.profession || '',
            office: a.office,
            folder: a.cwd,
            status: !a.running ? 'out of the office' : a.status === 'working' ? 'working' : a.attention || a.status === 'calling' ? 'waiting for the user' : a.activity && !['idle', 'waiting', 'arrived'].includes(a.activity.key) ? 'working' : 'free',
            doing: a.activity?.text || '',
            task: a.task?.text || '',
          }));
        return ok(JSON.stringify(list, null, 1));
      },

      async send_task(me, { agent_id, task, reply }) {
        const target = byId(String(agent_id || ''));
        if (!target) return fail('Unknown agent_id. Use list_agents.');
        if (target.id === me.id) return fail('You cannot send a task to yourself.');
        const text = String(task || '').trim();
        if (!text) return fail('Empty task.');
        const r = await api('/api/boards/add', { cwd: target.cwd, title: firstLine(text), details: `${text}\n\n(de ${me.name})`, column: target.id, start: true });
        if (r.error === 'notFound' && !r.ok) {
          // Mini Office sem a API de cards (versão antiga): entrega como recado direto.
          const m = await api(`/api/agents/${target.id}/message`, { text: `[Tarefa de ${me.name}] ${text}` });
          if (m.error) return fail(`Could not deliver: ${m.error}`);
          return ok(`Delivered to ${target.name} as a direct message (this Mini Office version cannot create cards, so the answer does not come back automatically).`);
        }
        if (r.error && !r.ok) return fail(`Could not deliver: ${r.error}`);
        const board = await boardOf(target.cwd).catch(() => null);
        const card = board?.cards.filter((c) => c.column === target.id && c.title === firstLine(text)).pop();
        if (reply !== false && card) {
          const pending = { ...(getConfig().pendingReplies || {}) };
          pending[card.id] = { cwd: target.cwd, from: me.id, fromName: me.name, to: target.id, toName: target.name, task: text.slice(0, 300), at: Date.now() };
          await setConfig({ pendingReplies: pending });
        }
        return ok(`Delivered to ${target.name}. It starts right away and shows as a card on the board.${reply !== false ? ' When they finish you get their answer as a new message.' : ' You will not get a reply.'} Tell the user you passed this on to ${target.name}.`);
      },

      async add_task(me, { title, details }) {
        const r = await api('/api/boards/add', { cwd: me.cwd, title: String(title || ''), details: details || '', column: 'todo', start: false });
        if (r.error) return fail(r.error);
        const board = await boardOf(me.cwd).catch(() => null);
        const card = board?.cards.filter((c) => c.column === 'todo' && c.title === String(title).trim()).pop();
        return ok(card ? `Card created: ${card.id}` : 'Card created.');
      },

      async list_tasks(me) {
        const board = await boardOf(me.cwd);
        const names = new Map(board.columns.map((c) => [c.id, c.title || c.name || c.id]));
        const cards = [];
        for (const c of board.cards) {
          let details = '';
          if (c.column !== 'done' && c.hasDetails) {
            const d = await api('/api/boards/card', { cwd: me.cwd, id: c.id });
            details = d.details || '';
          }
          cards.push({ id: c.id, title: c.title, column: { id: c.column, name: names.get(c.column) || c.column }, details, createdAt: c.createdAt, startedAt: c.startedAt, run: c.run });
        }
        return ok(JSON.stringify({ columns: board.columns, cards }, null, 1));
      },

      async update_task(me, { card_id, title, details }) {
        const r = await api('/api/boards/edit', { cwd: me.cwd, id: String(card_id || ''), title, details });
        return r.error ? fail(r.error) : ok('Card updated.');
      },

      async move_task(me, { card_id, column }) {
        const r = await api('/api/boards/move', { cwd: me.cwd, id: String(card_id || ''), column: String(column || '') });
        return r.error ? fail(r.error) : ok('Card moved.');
      },

      async delete_task(me, { card_id }) {
        const r = await api('/api/boards/delete', { cwd: me.cwd, id: String(card_id || '') });
        return r.error ? fail(r.error) : ok('Card deleted.');
      },

      async read_notes(me, { note_id, folder }) {
        const r = await api('/api/notes/get', { cwd: folder || me.cwd });
        if (r.error) return fail(r.error);
        const notes = (r.notes || []).map((n) => ({ id: n.id, author: n.authorName || n.author, updatedAt: n.updatedAt, text: n.text }));
        const list = note_id ? notes.filter((n) => n.id === note_id) : notes;
        if (note_id && !list.length) return fail('Note not found.');
        return ok(JSON.stringify(list, null, 1));
      },

      async edit_notes(me, { note_id, folder, text, mode }) {
        const cwd = folder || me.cwd;
        let body = String(text ?? '');
        if (note_id && mode === 'append') {
          const r = await api('/api/notes/get', { cwd });
          const note = (r.notes || []).find((n) => n.id === note_id);
          if (!note) return fail('Note not found.');
          body = `${note.text}\n${body}`;
        } else if (!note_id && body.trim()) {
          // Pela porta do celular a nota sai com a pessoa como autora: assina no fim.
          body = `${body}\n\n— ${me.name}`;
        }
        const r = await api('/api/notes', { cwd, id: note_id || '', text: body });
        if (r.error) return fail(r.error);
        return ok(note_id ? (body.trim() ? 'Note updated.' : 'Note deleted.') : `Note created: ${r.id || ''}`);
      },

      // A lista "Atenção agora" da Central, para a coordenadora tratar até zerar.
      async attention_now(me) {
        if (me.id !== 'dona' && !isCoordinator(me)) return fail('Coordinator only.');
        const items = attention();
        if (!items.length) return ok('Atenção agora: vazia. Nada pendente. 🎉');
        return ok(`Atenção agora (${items.length}). Trate um por um até zerar; cada item sai sozinho quando resolvido:\n${items.map((x, i) => `${i + 1}. ${x.text}${x.agentId ? ` [agente ${x.agentId}]` : ''}${x.cardId ? ` [card ${x.cardId}]` : ''}${x.hint ? ` → ${x.hint}` : ''}`).join('\n')}`);
      },
      async attention_ack(me, { item }) {
        if (me.id !== 'dona' && !isCoordinator(me)) return fail('Coordinator only.');
        const items = attention();
        const x = items[Number(item) - 1];
        if (!x) return fail(`No item ${item}. Use attention_now: the list has ${items.length}.`);
        const r = await ack(x);
        if (r?.error) return fail(r.error);
        return ok(`Ciente: "${x.text}" saiu do Atenção agora. Faltam ${items.length - 1}. Use attention_now de novo: os números mudam.`);
      },
      // Escondida (bin/mcp-equipe.js usa para decidir se mostra as ferramentas da coordenação).
      async is_coordinator(me) {
        return ok(isCoordinator(me) ? 'yes' : 'no');
      },
      async answer_permission(me, { agent_id, option }) {
        if (!isCoordinator(me)) return fail('Only the coordinator can answer permission menus.');
        if (getConfig().relay?.enabled === false || getConfig().relay?.approvals === false) return fail('The user turned off permission answers by the coordinator in the Central.');
        const target = byId(String(agent_id || ''));
        if (!target) return fail('Unknown agent_id. Use list_agents.');
        if (target.id === me.id) return fail('You cannot answer your own permission menu: that one stays with the user.');
        const d = await api(`/api/agents/${target.id}`);
        if (d.error) return fail(d.error);
        const opts = d.menu?.options || [];
        const pick = opts.find((o) => Number(o.n) === Number(option));
        if (!d.menu || !opts.length) return fail(`${target.name} has no permission menu waiting now.`);
        if (!pick) return fail(`Option ${option} is not in the menu. Options: ${opts.map((o) => `${o.n}. ${o.label ?? o.text}`).join(' | ')}`);
        const r = await api(`/api/agents/${target.id}/choose`, { option: Number(pick.n) });
        if (r.error) return fail(`Could not answer: ${r.error}`);
        return ok(`Answered ${target.name}: ${pick.n}. ${pick.label ?? pick.text}`);
      },

      // Só a dona (pela ponte local): o fim da tela de um agente e o menu aberto, para conferir sem abrir o Mini Office.
      async agent_screen(me, { agent_id, lines = 40 }) {
        if (me.id !== 'dona') return fail('Only the app owner can read screens.');
        const target = byId(String(agent_id || ''));
        if (!target) return fail('Unknown agent_id. Use list_agents.');
        const d = await api(`/api/agents/${target.id}`);
        if (d.error) return fail(d.error);
        const raw = d.screen;
        const text = typeof raw === 'string' ? raw : Array.isArray(raw?.lines) ? raw.lines.join('\n') : '';
        const tail = text.split('\n').slice(-Math.min(Math.max(Number(lines) || 40, 5), 200)).join('\n');
        const menu = d.menu?.options?.length ? `\n\nMenu: ${d.menu.options.map((o) => `${o.n}. ${o.label ?? o.text}`).join(' | ')}` : '';
        return ok(`${target.name}: ${d.agent?.running ? 'no escritório' : 'fora'}${d.agent?.attention ? ` · ${d.agent.attention}` : ''}\n\n${tail}${menu}`);
      },

      // Só a dona (pela ponte local, com o token): troca nome, cargo ou instruções de um agente.
      // Não aparece para os agentes (bin/mcp-equipe.js não lista).
      async edit_agent(me, { agent_id, fields }) {
        if (me.id !== 'dona') return fail('Only the app owner can edit agents.');
        const target = byId(String(agent_id || ''));
        if (!target) return fail('Unknown agent_id. Use list_agents.');
        const allowed = ['name', 'profession', 'instructions', 'provider', 'model', 'effort', 'command'];
        const change = Object.fromEntries(Object.entries(fields || {}).filter(([k, v]) => allowed.includes(k) && typeof v === 'string'));
        if (!Object.keys(change).length) return fail(`Nothing to change. Fields: ${allowed.join(', ')}`);
        if ((change.instructions || '').length > 20000) return fail('Instructions are longer than 20000 characters.');
        const p = await api(`/api/agents/${target.id}/profile`);
        if (p.error || !p.name) return fail(p.error || 'Could not read the profile.');
        const body = { name: p.name, profession: p.profession || '', instructions: p.instructions || '', appearance: p.appearance || undefined, provider: p.provider, model: p.model || '', effort: p.effort || '', command: p.command || '', ...change };
        const r = await api(`/api/agents/${target.id}/profile`, body);
        if (r.error) return fail(`Could not save: ${r.error}`);
        return ok(`Saved ${Object.keys(change).join(', ')} for ${body.name}.`);
      },

      async set_current_task(me, { agent_id, text }) {
        // A porta do celular não muda essa etiqueta; guarda como nota curta para a pessoa ver.
        const target = agent_id ? byId(agent_id) : me;
        if (!text) return ok('Nothing to set.');
        return ok(`The current-task label is not available in the backup AI. Tell the user: "${target?.name || me.name}: ${String(text).slice(0, 60)}".`);
      },
    };

    async function call({ agent, tool, args }) {
      const me = who(agent);
      if (!me) return fail('A Central não reconheceu este agente no Mini Office.');
      if (!tools[tool]) return fail(`Unknown tool: ${tool}`);
      try {
        return await tools[tool](me, args || {});
      } catch (err) {
        return fail(String(err?.message || err));
      }
    }

    // Respostas pendentes: quando o card do colega termina (revisar) ou vai para Concluído, manda
    // a última resposta dele para quem pediu.
    let watching = false;
    async function deliverReplies(liveBoards) {
      const pending = getConfig().pendingReplies || {};
      const ids = Object.keys(pending);
      if (!ids.length || watching || !liveBoards?.offices) return;
      watching = true;
      try {
        const next = { ...pending };
        for (const id of ids) {
          const p = pending[id];
          const card = liveBoards.offices.find((o) => o.cwd === p.cwd)?.cards.find((c) => c.id === id);
          const finished = !card || card.column === 'done' || card.run === 'review';
          const stopped = card && card.run === 'stopped';
          if (Date.now() - p.at > 3 * 24 * 3600000) {
            delete next[id];
            continue;
          }
          if (!finished && !stopped) continue;
          let text;
          if (stopped) text = `${REPLY_MARK} ${p.toName} parou antes de terminar a tarefa que você passou: "${p.task}".`;
          else {
            const d = card ? await api('/api/boards/card', { cwd: p.cwd, id }) : {};
            text = `${REPLY_MARK} ${p.toName} terminou a tarefa que você passou ("${p.task.slice(0, 160)}"). Resposta final:\n\n${d.reply?.text || '(sem texto)'}`;
          }
          const r = await api(`/api/agents/${p.from}/message`, { text });
          if (!r.error || r.error === 'empty') delete next[id];
        }
        await setConfig({ pendingReplies: next });
      } finally {
        watching = false;
      }
    }

    return { call, deliverReplies, tools: Object.keys(tools) };
  }

  return { pickCoordinator, create, REPLY_MARK };
})();

if (typeof module !== 'undefined') module.exports = Team;
