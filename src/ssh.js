// Integrated SSH terminal (tabbed sessions + MobaXterm-style live status bar).
// main.js re-renders #app from scratch every second, which would tear down a live terminal
// (focus, selection, scrollback position). So the whole SSH view lives in one persistent
// element on <body> and is simply laid over the placeholder slot that main.js renders.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

const HOSTS_STORAGE_KEY = 'nodeatlas-ssh-hosts';
const CPU_HISTORY = 24;
const terminalTheme = {
  background: '#0d1318', foreground: '#dbe3e6', cursor: '#66d797', cursorAccent: '#0d1318', selectionBackground: '#2c5a45',
  black: '#1b242b', red: '#ef6b67', green: '#5fd492', yellow: '#e8b95a', blue: '#6aa7e6', magenta: '#b48ee0', cyan: '#4fc6c9', white: '#dbe3e6',
  brightBlack: '#5b6a73', brightRed: '#ff8b87', brightGreen: '#82e6ad', brightYellow: '#f4cf7f', brightBlue: '#8fc0f2', brightMagenta: '#cbaaf0', brightCyan: '#78dcde', brightWhite: '#ffffff',
};

const sessions = [];
let activeSessionId = '';
let connectForm = null; // { host, port, username, nodeName } while the "new session" form is open
let root = null;
let slot = null;
let slotObserver = null;
let nextSessionId = 1;
let onSessionsChanged = () => {};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function loadSavedHosts() {
  try { return JSON.parse(localStorage.getItem(HOSTS_STORAGE_KEY) || '{}') || {}; } catch { return {}; }
}

function rememberHost(host, port, username) {
  // Only the username and port are remembered; passwords are never stored.
  try {
    const saved = loadSavedHosts();
    saved[host] = { port, username };
    localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(saved));
  } catch { /* storage unavailable */ }
}

function getSshSocketUrl() {
  const apiPort = new URLSearchParams(window.location.search).get('apiPort');
  if (apiPort) return `ws://127.0.0.1:${apiPort}/api/ssh`;
  return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/ssh`;
}

export function formatBitRate(bits) {
  if (bits === null || bits === undefined || !Number.isFinite(bits)) return '--';
  const units = ['b/s', 'Kb/s', 'Mb/s', 'Gb/s'];
  let value = bits;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  // MobaXterm shows small link rates in Mb/s; keep everything >= 1 Kb/s readable with two decimals.
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unit]}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '--';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit >= 3 ? 2 : 0)} ${units[unit]}`;
}

export function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return '--';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days >= 1) return `${days} day${days === 1 ? '' : 's'}`;
  if (hours >= 1) return `${hours}h ${minutes}m`;
  return `${minutes} min`;
}

function levelClass(percent) {
  if (!Number.isFinite(percent)) return '';
  return percent >= 90 ? 'critical' : percent >= 70 ? 'warn' : '';
}

function renderCpuGraph(history) {
  const bars = Array.from({ length: CPU_HISTORY }, (_, index) => history[index - (CPU_HISTORY - history.length)]);
  return `<span class="ssh-cpu-graph" aria-hidden="true">${bars.map((value) => `<i style="height:${Number.isFinite(value) ? Math.max(4, value) : 0}%"></i>`).join('')}</span>`;
}

export function renderSshStatusBar(session) {
  if (!session) return '';
  const { stats, state } = session;
  if (state !== 'connected' && !stats) {
    return `<span class="ssh-stat"><span class="ssh-state-dot ${state}"></span>${escapeHtml(session.statusMessage || state)}</span>`;
  }
  if (stats && stats.supported === false) {
    return `<span class="ssh-stat host"><span class="ssh-state-dot ${state}"></span>${escapeHtml(session.username)}@${escapeHtml(session.host)}</span><span class="ssh-stat muted">Live stats need a Linux host with /proc</span>`;
  }
  if (!stats) return `<span class="ssh-stat"><span class="ssh-state-dot ${state}"></span>Collecting remote stats...</span>`;
  const memoryPercent = stats.memory ? Math.round((stats.memory.used / stats.memory.total) * 100) : null;
  const users = stats.users?.length ? stats.users.map((user) => `${escapeHtml(user.name)}${user.sessions > 1 ? ` (x${user.sessions})` : ''}`).join(', ') : '--';
  return [
    `<span class="ssh-stat host" title="${escapeHtml(stats.os || '')}"><span class="ssh-state-dot ${state}"></span>${escapeHtml(stats.hostname || session.host)}</span>`,
    `<span class="ssh-stat ${levelClass(stats.cpu)}" title="CPU usage"><span class="ssh-stat-icon">▦</span><b>${stats.cpu ?? '--'}%</b>${renderCpuGraph(session.cpuHistory)}</span>`,
    `<span class="ssh-stat ${levelClass(memoryPercent)}" title="Memory used / total${memoryPercent !== null ? ` (${memoryPercent}%)` : ''}"><span class="ssh-stat-icon">▤</span><b>${stats.memory ? `${formatBytes(stats.memory.used)} / ${formatBytes(stats.memory.total)}` : '--'}</b></span>`,
    `<span class="ssh-stat upload" title="Upload (all interfaces except lo)"><span class="ssh-stat-icon">⇡</span>${formatBitRate(stats.txRate)}</span>`,
    `<span class="ssh-stat download" title="Download (all interfaces except lo)"><span class="ssh-stat-icon">⇣</span>${formatBitRate(stats.rxRate)}</span>`,
    `<span class="ssh-stat" title="Uptime"><span class="ssh-stat-icon">◷</span>${formatUptime(stats.uptimeSeconds)}</span>`,
    `<span class="ssh-stat" title="Logged-in users"><span class="ssh-stat-icon">☺</span>${users}</span>`,
    stats.disks?.length ? `<span class="ssh-stat disks" title="Disk usage"><span class="ssh-stat-icon">◫</span>${stats.disks.map((disk) => `<span class="ssh-disk ${levelClass(disk.percent)}">${escapeHtml(disk.mount)}: ${disk.percent}%</span>`).join('')}</span>` : '',
  ].join('');
}

function ensureRoot() {
  if (root) return root;
  root = document.createElement('div');
  root.className = 'ssh-view';
  root.hidden = true;
  root.innerHTML = '<div class="ssh-tabs" role="tablist" aria-label="SSH sessions"></div><div class="ssh-panes"></div><div class="ssh-connect-host"></div><footer class="ssh-statusbar" aria-live="off"></footer>';
  document.body.append(root);
  root.querySelector('.ssh-tabs').addEventListener('click', (event) => {
    const close = event.target.closest('[data-close-session]');
    if (close) { closeSession(close.dataset.closeSession); return; }
    const tab = event.target.closest('[data-session-id]');
    if (tab) { activateSession(tab.dataset.sessionId); return; }
    if (event.target.closest('.ssh-tab-add')) openConnectForm();
  });
  root.querySelector('.ssh-tabs').addEventListener('auxclick', (event) => {
    const tab = event.target.closest('[data-session-id]');
    if (event.button === 1 && tab) closeSession(tab.dataset.sessionId);
  });
  window.addEventListener('resize', layout);
  return root;
}

function renderTabs() {
  const tabs = root.querySelector('.ssh-tabs');
  tabs.innerHTML = `${sessions.map((session) => `<div class="ssh-tab ${session.id === activeSessionId && !connectForm ? 'active' : ''}" role="tab" aria-selected="${session.id === activeSessionId}" data-session-id="${session.id}" title="${escapeHtml(`${session.username}@${session.host}:${session.port}`)}"><span class="ssh-state-dot ${session.state}"></span><span class="ssh-tab-title">${escapeHtml(session.title)}</span><button class="ssh-tab-close" data-close-session="${session.id}" title="Close session" aria-label="Close ${escapeHtml(session.title)}">×</button></div>`).join('')}<button class="ssh-tab-add ${connectForm ? 'active' : ''}" title="New SSH session" aria-label="New SSH session">＋</button>`;
}

function renderStatusBar() {
  const bar = root.querySelector('.ssh-statusbar');
  const session = connectForm ? null : sessions.find((item) => item.id === activeSessionId);
  bar.innerHTML = session ? renderSshStatusBar(session) : '<span class="ssh-stat muted">No active session</span>';
}

function renderConnectForm() {
  const host = root.querySelector('.ssh-connect-host');
  if (!connectForm) { host.innerHTML = ''; host.hidden = true; return; }
  host.hidden = false;
  const values = connectForm;
  host.innerHTML = `<form class="ssh-connect" id="ssh-connect-form" autocomplete="off">
    <div class="ssh-connect-title"><span class="ssh-connect-mark">&gt;_</span><div><h2>New SSH session</h2><p>${values.nodeName ? `Connect to ${escapeHtml(values.nodeName)}` : 'Open a terminal on any host'}</p></div></div>
    <div class="ssh-connect-grid">
      <label class="wide"><span>Remote host</span><input name="host" required value="${escapeHtml(values.host || '')}" placeholder="192.168.88.1" /></label>
      <label><span>Port</span><input name="port" type="number" min="1" max="65535" value="${escapeHtml(values.port || 22)}" /></label>
      <label class="wide"><span>Username</span><input name="username" required value="${escapeHtml(values.username || '')}" placeholder="root" /></label>
      <label class="wide full"><span>Password</span><input name="password" type="password" autocomplete="new-password" placeholder="Not saved" /></label>
      <details class="full"><summary>Private key (optional)</summary><label><span>Paste an OpenSSH / PEM private key</span><textarea name="privateKey" rows="4" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label><label><span>Key passphrase</span><input name="passphrase" type="password" autocomplete="new-password" /></label></details>
    </div>
    <p class="ssh-connect-note">Live CPU, memory, network, user and disk stats appear in the status bar for Linux hosts.</p>
    <div class="ssh-connect-actions">${sessions.length ? '<button type="button" class="outline-btn" id="ssh-connect-cancel">Cancel</button>' : ''}<button type="submit" class="primary-btn">Connect</button></div>
  </form>`;
  const form = host.querySelector('form');
  const hostInput = form.elements.host;
  hostInput.addEventListener('change', () => {
    const saved = loadSavedHosts()[hostInput.value.trim()];
    if (saved && !form.elements.username.value) form.elements.username.value = saved.username || '';
    if (saved?.port) form.elements.port.value = saved.port;
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    connectForm = null;
    startSession({ host: data.host.trim(), port: Number(data.port) || 22, username: data.username.trim(), password: data.password, privateKey: data.privateKey.trim(), passphrase: data.passphrase, title: values.nodeName });
  });
  form.querySelector('#ssh-connect-cancel')?.addEventListener('click', () => { connectForm = null; refresh(); });
  setTimeout(() => (values.host && values.username ? form.elements.password : values.host ? form.elements.username : hostInput).focus(), 0);
}

function refresh() {
  ensureRoot();
  renderTabs();
  renderConnectForm();
  for (const session of sessions) session.pane.hidden = Boolean(connectForm) || session.id !== activeSessionId;
  renderStatusBar();
  if (!connectForm && !sessions.length) openConnectForm();
  fitActive();
  onSessionsChanged(sessions.length);
}

function fitActive() {
  const session = sessions.find((item) => item.id === activeSessionId);
  if (!session || session.pane.hidden || root.hidden) return;
  requestAnimationFrame(() => {
    try { session.fit.fit(); } catch { /* not visible yet */ }
  });
}

function activateSession(id) {
  activeSessionId = id;
  connectForm = null;
  refresh();
  sessions.find((item) => item.id === id)?.term.focus();
}

function closeSession(id) {
  const index = sessions.findIndex((item) => item.id === id);
  if (index === -1) return;
  const [session] = sessions.splice(index, 1);
  session.closing = true;
  try { session.ws?.close(); } catch { /* already closed */ }
  session.term.dispose();
  session.pane.remove();
  if (activeSessionId === id) activeSessionId = sessions[Math.min(index, sessions.length - 1)]?.id || '';
  refresh();
}

function setSessionState(session, state, message) {
  session.state = state;
  if (message) session.statusMessage = message;
  renderTabs();
  if (session.id === activeSessionId) renderStatusBar();
}

function connectSocket(session, credentials) {
  const ws = new WebSocket(getSshSocketUrl());
  session.ws = ws;
  session.stats = null;
  session.cpuHistory = [];
  setSessionState(session, 'connecting', `Connecting to ${session.host}:${session.port}...`);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'connect', host: session.host, port: session.port, username: session.username, ...credentials, cols: session.term.cols, rows: session.term.rows }));
  });
  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'data') session.term.write(message.data);
    else if (message.type === 'hostkey') session.term.writeln(`\x1b[90mHost key fingerprint: ${message.fingerprint}\x1b[0m`);
    else if (message.type === 'status') {
      if (message.state === 'connected') {
        rememberHost(session.host, session.port, session.username);
        session.term.focus();
      }
      if (message.state === 'closed') session.term.writeln(`\r\n\x1b[33m${message.message}\x1b[0m \x1b[90m(press Enter to reconnect)\x1b[0m`);
      setSessionState(session, message.state, message.message);
    } else if (message.type === 'error') {
      session.term.writeln(`\r\n\x1b[31m${message.message}\x1b[0m \x1b[90m(press Enter to retry)\x1b[0m`);
      setSessionState(session, 'error', message.message);
    } else if (message.type === 'stats') {
      session.stats = message.stats;
      if (Number.isFinite(message.stats.cpu)) session.cpuHistory = [...session.cpuHistory, message.stats.cpu].slice(-CPU_HISTORY);
      if (message.stats.hostname && !session.customTitle) {
        session.title = message.stats.hostname;
        renderTabs();
      }
      if (session.id === activeSessionId && !connectForm) renderStatusBar();
    }
  });
  ws.addEventListener('close', () => {
    if (session.closing || session.ws !== ws) return;
    if (session.state === 'connecting' || session.state === 'connected') {
      session.term.writeln('\r\n\x1b[33mDisconnected.\x1b[0m \x1b[90m(press Enter to reconnect)\x1b[0m');
      setSessionState(session, 'closed', 'Disconnected.');
    }
  });
}

function startSession({ host, port, username, password, privateKey, passphrase, title }) {
  ensureRoot();
  const id = `ssh-${nextSessionId++}`;
  const pane = document.createElement('div');
  pane.className = 'ssh-pane';
  root.querySelector('.ssh-panes').append(pane);
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: "'DM Mono', 'Cascadia Mono', Consolas, 'DejaVu Sans Mono', monospace",
    fontSize: 13,
    scrollback: 5000,
    theme: terminalTheme,
    allowProposedApi: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const session = { id, host, port, username, title: title || host, customTitle: Boolean(title), term, fit, pane, ws: null, state: 'connecting', statusMessage: '', stats: null, cpuHistory: [] };
  // Credentials stay only in this closure so Enter can reconnect a dropped session.
  const credentials = { password, privateKey, passphrase };

  term.onData((data) => {
    if (session.state === 'connected') {
      session.ws?.send(JSON.stringify({ type: 'data', data }));
    } else if ((session.state === 'closed' || session.state === 'error') && data === '\r') {
      term.writeln('');
      connectSocket(session, credentials);
    }
  });
  term.onResize(({ cols, rows }) => {
    if (session.ws?.readyState === WebSocket.OPEN) session.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
  });
  // MobaXterm-style clipboard: selecting copies, right-click pastes; Ctrl+Shift+C/V also work.
  term.onSelectionChange(() => {
    const text = term.getSelection();
    if (text) navigator.clipboard?.writeText(text).catch(() => {});
  });
  pane.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    navigator.clipboard?.readText().then((text) => text && term.paste(text)).catch(() => {});
  });
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown' || !event.ctrlKey || !event.shiftKey) return true;
    if (event.code === 'KeyC') { navigator.clipboard?.writeText(term.getSelection()).catch(() => {}); return false; }
    if (event.code === 'KeyV') { navigator.clipboard?.readText().then((text) => text && term.paste(text)).catch(() => {}); return false; }
    return true;
  });

  sessions.push(session);
  activeSessionId = id;
  refresh();
  requestAnimationFrame(() => {
    try { fit.fit(); } catch { /* hidden */ }
    connectSocket(session, credentials);
  });
}

function layout() {
  if (!root || root.hidden || !slot?.isConnected) return;
  const rect = slot.getBoundingClientRect();
  Object.assign(root.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  fitActive();
}

export function openConnectForm(prefill = {}) {
  const saved = prefill.host ? loadSavedHosts()[prefill.host] : null;
  connectForm = { host: prefill.host || '', port: prefill.port || saved?.port || 22, username: prefill.username || saved?.username || '', nodeName: prefill.nodeName || '' };
  refresh();
}

// Called by main.js after every render while the SSH view is active.
export function mountSshView(nextSlot) {
  ensureRoot();
  const wasHidden = root.hidden;
  root.hidden = false;
  if (nextSlot !== slot) {
    slot = nextSlot;
    slotObserver?.disconnect();
    slotObserver = new ResizeObserver(layout);
    slotObserver.observe(slot);
  }
  layout();
  if (wasHidden) refresh();
}

export function hideSshView() {
  if (!root || root.hidden) return;
  root.hidden = true;
  slotObserver?.disconnect();
  slot = null;
}

export function getSshSessionCount() {
  return sessions.length;
}

export function onSshSessionsChanged(callback) {
  onSessionsChanged = callback;
}
