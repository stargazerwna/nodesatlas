// WebSocket <-> SSH bridge for the integrated terminal tab.
// The browser can't speak SSH, so each terminal tab opens a WebSocket to /api/ssh and this
// module relays keystrokes and output over an ssh2 shell. A second, silent exec channel
// samples /proc on the remote host every few seconds to feed the terminal's live status bar.
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import { WebSocketServer } from 'ws';

const SSH_PATH = '/api/ssh';
const STATS_INTERVAL_MS = 3000;
const CONNECT_TIMEOUT_MS = 15000;
const MAX_DISKS = 6;

// Section markers keep parsing robust even when a command is missing on a minimal host (BusyBox, etc.).
const STATS_SCRIPT = [
  'export LC_ALL=C',
  'echo @host; (hostname || cat /proc/sys/kernel/hostname) 2>/dev/null',
  'echo @os; (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -sr 2>/dev/null',
  'echo @stat; head -n1 /proc/stat 2>/dev/null',
  'echo @mem; grep -E "^(MemTotal|MemAvailable|MemFree|Buffers|Cached):" /proc/meminfo 2>/dev/null',
  'echo @uptime; cat /proc/uptime 2>/dev/null',
  'echo @net; cat /proc/net/dev 2>/dev/null',
  'echo @users; who 2>/dev/null | awk \'{print $1}\'',
  'echo @df; df -P 2>/dev/null',
  'echo @end',
].join('; ');

const PSEUDO_FILESYSTEMS = /^(tmpfs|devtmpfs|udev|none|overlay|shm|run|cgroup2?|proc|sysfs|efivarfs|squashfs)$/i;
const HIDDEN_MOUNT_PREFIXES = ['/dev', '/run', '/sys', '/proc', '/snap', '/var/lib/docker', '/boot/efi'];

function splitSections(output) {
  const sections = {};
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    const marker = line.match(/^@(\w+)$/);
    if (marker) { current = marker[1]; sections[current] = []; continue; }
    if (current && line.trim()) sections[current].push(line);
  }
  return sections;
}

function parseCpu(lines) {
  const fields = (lines?.[0] || '').trim().split(/\s+/);
  if (fields[0] !== 'cpu') return null;
  const values = fields.slice(1).map(Number).filter(Number.isFinite);
  if (values.length < 4) return null;
  const idle = values[3] + (values[4] || 0); // idle + iowait
  const total = values.reduce((sum, value) => sum + value, 0);
  return { idle, total };
}

function parseMemory(lines) {
  const values = {};
  for (const line of lines || []) {
    const match = line.match(/^(\w+):\s+(\d+)/);
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  if (!values.MemTotal) return null;
  const available = values.MemAvailable ?? ((values.MemFree || 0) + (values.Buffers || 0) + (values.Cached || 0));
  return { total: values.MemTotal, used: Math.max(0, values.MemTotal - available) };
}

function parseNetwork(lines) {
  let rx = 0;
  let tx = 0;
  let found = false;
  for (const line of lines || []) {
    const match = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!match || match[1] === 'lo') continue;
    const values = match[2].trim().split(/\s+/).map(Number);
    if (values.length < 9) continue;
    rx += values[0];
    tx += values[8];
    found = true;
  }
  return found ? { rx, tx } : null;
}

function parseDisks(lines) {
  const disks = [];
  for (const line of (lines || []).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [filesystem, , , , capacity] = parts;
    const mount = parts.slice(5).join(' ');
    const isTmp = mount === '/tmp';
    if (!isTmp && PSEUDO_FILESYSTEMS.test(filesystem)) continue;
    if (HIDDEN_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`))) continue;
    const percent = Number.parseInt(capacity, 10);
    if (!Number.isFinite(percent)) continue;
    if (disks.some((disk) => disk.mount === mount)) continue;
    disks.push({ mount, percent });
  }
  disks.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)));
  return disks.slice(0, MAX_DISKS);
}

function parseUsers(lines) {
  const counts = new Map();
  for (const user of lines || []) counts.set(user.trim(), (counts.get(user.trim()) || 0) + 1);
  return [...counts].map(([name, sessions]) => ({ name, sessions }));
}

export function parseStatsOutput(output, previous = null, now = Date.now()) {
  const sections = splitSections(output);
  const cpuSample = parseCpu(sections.stat);
  const network = parseNetwork(sections.net);
  const uptimeSeconds = Number.parseFloat(sections.uptime?.[0]);
  const stats = {
    hostname: sections.host?.[0]?.trim() || '',
    os: sections.os?.[0]?.trim() || '',
    cpu: null,
    memory: parseMemory(sections.mem),
    rxRate: null,
    txRate: null,
    uptimeSeconds: Number.isFinite(uptimeSeconds) ? uptimeSeconds : null,
    users: parseUsers(sections.users),
    disks: parseDisks(sections.df),
  };
  if (cpuSample && previous?.cpuSample) {
    const total = cpuSample.total - previous.cpuSample.total;
    const idle = cpuSample.idle - previous.cpuSample.idle;
    if (total > 0) stats.cpu = Math.min(100, Math.max(0, Math.round(((total - idle) / total) * 100)));
  }
  if (network && previous?.network && Number.isFinite(previous.time)) {
    const seconds = (now - previous.time) / 1000;
    if (seconds > 0) {
      stats.rxRate = Math.max(0, ((network.rx - previous.network.rx) * 8) / seconds);
      stats.txRate = Math.max(0, ((network.tx - previous.network.tx) * 8) / seconds);
    }
  }
  stats.supported = Boolean(cpuSample || stats.memory || network || stats.disks.length);
  return { stats, sample: { cpuSample, network, time: now } };
}

function isAllowedOrigin(request) {
  const origin = request.headers.origin;
  // Electron's file:// pages send "null" or "file://"; non-browser clients send no Origin at all.
  if (!origin || origin === 'null' || origin.startsWith('file://')) return true;
  try {
    const { hostname, host } = new URL(origin);
    if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return true;
    // Same-origin access when the web UI is served from this backend on a LAN address.
    return host === request.headers.host;
  } catch {
    return false;
  }
}

function runExec(client, command) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error);
      let output = '';
      stream.on('data', (chunk) => { output += chunk.toString('utf8'); });
      stream.stderr.on('data', () => {});
      stream.on('close', () => resolve(output));
      stream.on('error', reject);
    });
  });
}

function handleConnection(socket) {
  const client = new Client();
  let shell = null;
  let statsTimer = null;
  let statsSample = null;
  let statsInFlight = false;
  let statsFailures = 0;
  let closed = false;
  let connectRequested = false;

  const send = (message) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(statsTimer);
    try { shell?.close(); } catch { /* already closed */ }
    client.end();
    if (socket.readyState === socket.OPEN) socket.close();
  };

  const pollStats = async () => {
    if (statsInFlight || closed) return;
    statsInFlight = true;
    try {
      const output = await runExec(client, STATS_SCRIPT);
      const { stats, sample } = parseStatsOutput(output, statsSample);
      statsSample = sample;
      if (!stats.supported) {
        // RouterOS and other non-Linux shells can't run the probe; stop asking instead of spamming them.
        send({ type: 'stats', stats: { supported: false } });
        clearInterval(statsTimer);
        return;
      }
      statsFailures = 0;
      send({ type: 'stats', stats });
    } catch {
      statsFailures += 1;
      if (statsFailures >= 3) {
        clearInterval(statsTimer);
        send({ type: 'stats', stats: { supported: false } });
      }
    } finally {
      statsInFlight = false;
    }
  };

  const connect = (options) => {
    const host = String(options.host || '').trim();
    const username = String(options.username || '').trim();
    const port = Number(options.port) || 22;
    if (!host || !username) {
      send({ type: 'error', message: 'Host and username are required.' });
      return cleanup();
    }
    const password = typeof options.password === 'string' ? options.password : '';
    const cols = Number(options.cols) || 80;
    const rows = Number(options.rows) || 24;

    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      finish(prompts.map(() => password));
    });
    client.on('ready', () => {
      send({ type: 'status', state: 'connected', message: `Connected to ${username}@${host}:${port}` });
      client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
        if (error) {
          send({ type: 'error', message: `Could not open a shell: ${error.message}` });
          return cleanup();
        }
        shell = stream;
        const decoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        stream.on('data', (chunk) => send({ type: 'data', data: decoder.write(chunk) }));
        stream.stderr.on('data', (chunk) => send({ type: 'data', data: errDecoder.write(chunk) }));
        stream.on('close', () => {
          send({ type: 'status', state: 'closed', message: 'Session closed.' });
          cleanup();
        });
        pollStats();
        statsTimer = setInterval(pollStats, STATS_INTERVAL_MS);
      });
    });
    client.on('error', (error) => {
      const message = error.level === 'client-authentication'
        ? 'Authentication failed. Check the username and password.'
        : error.message || 'SSH connection failed.';
      send({ type: 'error', message });
      cleanup();
    });
    client.on('close', () => {
      if (!closed) send({ type: 'status', state: 'closed', message: 'Connection closed.' });
      cleanup();
    });

    send({ type: 'status', state: 'connecting', message: `Connecting to ${host}:${port}...` });
    try {
      client.connect({
        host,
        port,
        username,
        password: password || undefined,
        privateKey: options.privateKey || undefined,
        passphrase: options.passphrase || undefined,
        tryKeyboard: true,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 15000,
        // There's no known_hosts store yet: accept the key but show its fingerprint so users can verify it.
        hostVerifier: (key) => {
          const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
          send({ type: 'hostkey', fingerprint });
          return true;
        },
      });
    } catch (error) {
      send({ type: 'error', message: error.message || 'SSH connection failed.' });
      cleanup();
    }
  };

  socket.on('message', (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.type === 'connect' && !connectRequested) {
      connectRequested = true;
      connect(message);
    } else if (message.type === 'data' && shell && typeof message.data === 'string') {
      shell.write(message.data);
    } else if (message.type === 'resize' && shell) {
      const cols = Math.max(1, Math.min(1000, Number(message.cols) || 80));
      const rows = Math.max(1, Math.min(500, Number(message.rows) || 24));
      shell.setWindow(rows, cols, 0, 0);
    }
  });
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

export function attachSshBridge(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  wss.on('connection', handleConnection);
  server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url || '/', 'http://localhost');
    if (pathname !== SSH_PATH) return socket.destroy();
    if (!isAllowedOrigin(request)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });
  return wss;
}
