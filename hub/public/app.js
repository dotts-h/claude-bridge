'use strict';

const MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'];
const AUTHOR_LABEL = { human: 'Human', bot: 'Bot' };
const $ = (id) => document.getElementById(id);

const state = { token: '', current: null, lastSeq: 0, poll: 0, messageEls: new Map() };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  for (const c of children) node.append(c);
  return node;
}

async function api(method, route, body) {
  const res = await fetch(route, {
    method,
    headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    signOut();
    throw new Error('token rejected');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function signOut() {
  localStorage.removeItem('bridgeToken');
  state.token = '';
  $('app').hidden = true;
  $('login').hidden = false;
}

function fillModes(select) {
  for (const m of MODES) select.append(el('option', { value: m, textContent: m }));
}

async function refreshSessions() {
  const [sessions, workers] = await Promise.all([api('GET', '/api/sessions'), api('GET', '/api/workers')]);
  $('workers').textContent = workers.length
    ? `Workers online: ${workers.map((w) => `${w.workerId} (up to ${w.maxMode})`).join(', ')}`
    : 'No worker online. Messages will wait in the queue.';
  $('roots').replaceChildren(...workers.flatMap((w) => w.roots.map((r) => el('option', { value: r }))));
  $('sessions').replaceChildren(
    ...sessions.map((s) =>
      el(
        'li',
        { class: s.id === state.current ? 'active' : '', onclick: () => openSession(s.id) },
        el('div', { class: 'title', textContent: s.title || '(no messages yet)' }),
        el('div', { class: 'muted small', textContent: `${s.cwd} · ${s.status}${s.queued ? ` · ${s.queued} queued` : ''}${s.pendingPermissions ? ' · needs approval' : ''}` }),
      ),
    ),
  );
}

async function refreshSnapshot() {
  const s = await api('GET', `/api/sessions/${state.current}`);
  $('s-title').textContent = s.title || 'New session';
  $('s-cwd').textContent = s.cwd;
  $('s-claude').textContent = s.claudeSessionId
    ? `Claude session ${s.claudeSessionId}${s.reportedModel ? ` on ${s.reportedModel}` : ''}`
    : 'no Claude session yet';
  $('s-status').textContent = s.workerOnline ? s.status : `${s.status}, worker offline`;
  $('s-status').className = `badge ${s.status}`;
  $('s-mode').value = s.mode;
  $('interrupt').disabled = s.status === 'idle';
  const queued = new Set(s.queue.map((m) => m.messageId));
  for (const [id, node] of state.messageEls) node.classList.toggle('queued', queued.has(id));
  $('permissions').replaceChildren(
    ...s.pendingPermissions.map((p) =>
      el(
        'div',
        { class: 'permission' },
        el('div', {}, el('strong', { textContent: `Claude wants to use ${p.toolName}` })),
        el('pre', { textContent: JSON.stringify(p.input, null, 2) }),
        el('button', { textContent: 'Allow', onclick: () => answer(p.requestId, true) }),
        el('button', { class: 'danger', textContent: 'Deny', onclick: () => answer(p.requestId, false) }),
      ),
    ),
  );
}

async function answer(requestId, allow) {
  await api('POST', `/api/sessions/${state.current}/permissions/${requestId}`, { allow }).catch(alert);
}

function note(text, cls = '') {
  return el('li', { class: `note ${cls}`, textContent: text });
}

function render(e) {
  switch (e.type) {
    case 'session_created':
      return note(
        `Session started in ${e.cwd} (${e.mode}${e.model ? `, ${e.model}` : ''})${e.allowedTools?.length ? `, pre-approved ${e.allowedTools.join(', ')}` : ''}${e.resume ? `, resuming ${e.resume}` : ''}`,
      );
    case 'message_queued': {
      const node = el(
        'li',
        { class: `msg ${e.author} queued` },
        el('div', { class: 'who' }, AUTHOR_LABEL[e.author] || e.author, el('span', { class: 'tag', textContent: 'queued' })),
        el('div', { class: 'text', textContent: e.text }),
      );
      state.messageEls.set(e.messageId, node);
      return node;
    }
    case 'message_started': {
      const node = state.messageEls.get(e.messageId);
      node?.classList.remove('queued');
      return node ?? null;
    }
    case 'message_cancelled':
      state.messageEls.get(e.messageId)?.classList.add('cancelled');
      return null;
    case 'assistant_text':
      return el('li', { class: 'msg claude' }, el('div', { class: 'who', textContent: 'Claude' }), el('div', { class: 'text', textContent: e.text }));
    case 'tool_use':
      return el(
        'li',
        { class: 'tool' },
        el('details', {}, el('summary', { textContent: `Tool: ${e.name}` }), el('pre', { textContent: JSON.stringify(e.input, null, 2) })),
      );
    case 'tool_result':
      return el(
        'li',
        { class: `tool ${e.isError ? 'error' : ''}` },
        el('details', {}, el('summary', { textContent: e.isError ? 'Tool error' : 'Tool result' }), el('pre', { textContent: e.content })),
      );
    case 'permission_requested':
      return note(`Permission requested for ${e.toolName}`);
    case 'permission_resolved':
      return note(`${e.allow ? 'Allowed' : 'Denied'} by ${e.by}`);
    case 'turn_ended':
      return note(`Turn ended: ${e.outcome}${e.detail ? ` (${e.detail})` : ''}`, e.outcome);
    case 'mode_changed':
      return note(`Mode set to ${e.mode} by ${e.by}`);
    case 'interrupt_requested':
      return note(`Interrupted by ${e.by}`, 'interrupted');
    default:
      return null;
  }
}

async function pollLoop(id, generation) {
  while (state.current === id && state.poll === generation) {
    try {
      const events = await api('GET', `/api/sessions/${id}/events?after=${state.lastSeq}&wait=25`);
      if (state.current !== id || state.poll !== generation) return;
      const list = $('transcript');
      const stick = list.scrollTop + list.clientHeight >= list.scrollHeight - 40;
      for (const e of events) {
        state.lastSeq = e.seq;
        const node = render(e);
        if (node) list.append(node);
      }
      if (stick) list.scrollTop = list.scrollHeight;
      if (events.length) await Promise.all([refreshSnapshot(), refreshSessions()]);
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function openSession(id) {
  state.current = id;
  state.lastSeq = 0;
  state.poll += 1;
  state.messageEls.clear();
  history.replaceState(null, '', `#${id}`);
  $('transcript').replaceChildren();
  $('empty').hidden = true;
  $('session').hidden = false;
  await Promise.all([refreshSnapshot(), refreshSessions()]);
  void pollLoop(id, state.poll);
}

async function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  await refreshSessions();
  const fromHash = location.hash.slice(1);
  if (/^[\w-]{10,}$/.test(fromHash)) await openSession(fromHash).catch(() => {});
  setInterval(() => refreshSessions().catch(() => {}), 5000);
}

fillModes($('new-mode'));
fillModes($('s-mode'));

$('login').addEventListener('submit', (ev) => {
  ev.preventDefault();
  state.token = $('token').value.trim();
  localStorage.setItem('bridgeToken', state.token);
  start().catch((err) => alert(err.message));
});
$('logout').addEventListener('click', signOut);

$('new-session').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('new-error').textContent = '';
  try {
    const s = await api('POST', '/api/sessions', {
      cwd: $('new-cwd').value.trim(),
      mode: $('new-mode').value,
      resume: $('new-resume').value.trim() || undefined,
    });
    $('new-resume').value = '';
    await openSession(s.id);
  } catch (err) {
    $('new-error').textContent = err.message;
  }
});

$('composer').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const text = $('message').value.trim();
  if (!text) return;
  await api('POST', `/api/sessions/${state.current}/messages`, { text });
  $('message').value = '';
});
$('message').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) $('composer').requestSubmit();
});
$('interrupt').addEventListener('click', () => api('POST', `/api/sessions/${state.current}/interrupt`).catch(alert));
$('s-mode').addEventListener('change', () =>
  api('POST', `/api/sessions/${state.current}/mode`, { mode: $('s-mode').value }).catch((err) => {
    alert(err.message);
    return refreshSnapshot();
  }),
);

state.token = localStorage.getItem('bridgeToken') || '';
if (state.token) start().catch(() => signOut());
else $('login').hidden = false;
