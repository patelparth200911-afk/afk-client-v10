const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const mineflayer = require('mineflayer');

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = process.env.APP_PASSWORD || '';
// Without a password the panel is reachable from this computer only.
const HOST = PASSWORD ? '0.0.0.0' : '127.0.0.1';

const bots = new Map();
const clients = new Set();

const itemText = i => (i ? `${i.customName ? 'Named ' : ''}${i.displayName} x${i.count}` : '');

const view = s => ({
  slot: s.bot?.quickBarSlot ?? 0,
  hotbar: s.bot?.inventory?.slots.slice(36, 45).map(itemText) ?? [],
  name: s.cfg.username, host: s.cfg.host, state: s.state, sneaking: s.sneaking, viewPort: s.viewPort, canRepeat: !!(s.cfg.message && s.cfg.every), repeat: s.repeat,
  health: s.bot?.health ?? null, food: s.bot?.food ?? null
});
function send(type, data) {
  for (const res of clients) res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
}
const update = () => send('bots', [...bots.values()].map(view));
const log = (s, text) => send('log', { name: s.cfg.username, text, time: Date.now() });

function clearTimers(s) {
  s.timers.forEach(clearInterval);
  s.timers = [];
}

function closeView(s) {
  if (!s.viewPort) return;
  s.bot?.viewer?.close();
  s.viewPort = null;
}

// Starts or stops the repeating message to match s.repeat.
function sendRepeat(s) {
  s.bot.chat(s.cfg.message);
  log(s, `Sent repeat message: ${s.cfg.message}`);
}

function applyRepeat(s) {
  clearInterval(s.repeatTimer);
  const c = s.cfg;
  if (s.repeat && s.state === 'online' && c.message && c.every) {
    s.repeatTimer = setInterval(() => sendRepeat(s), c.every * 1000);
    s.timers.push(s.repeatTimer);
  }
}

function connect(s) {
  const c = s.cfg;
  const [host, port] = c.host.split(':');
  s.state = 'connecting';
  update();
  let bot;
  try {
    bot = mineflayer.createBot({
      host, port: port ? Number(port) : undefined,
      username: c.username,
      auth: c.online ? 'microsoft' : 'offline',
      version: c.version || false,
      viewDistance: 'tiny',
      profilesFolder: path.join(__dirname, 'auth-cache'),
      hideErrors: true,
      onMsaCode: d => log(s, `Sign in: open ${d.verification_uri} and enter ${d.user_code}`)
    });
  } catch (e) {
    s.state = 'offline';
    log(s, e.message);
    return update();
  }
  s.bot = bot;

  bot.once('spawn', () => {
    s.state = 'online';
    log(s, 'Joined the server');
    if (s.sneaking) bot.setControlState('sneak', true);
    if (c.antiAfk) s.timers.push(setInterval(() => {
      if (Date.now() < (s.manualUntil || 0)) return; // don't fight manual controls
      bot.swingArm('right');
      bot.look(Math.random() * Math.PI * 2, 0, true).catch(() => {});
      bot.setControlState('jump', true);
      setTimeout(() => bot.setControlState('jump', false), 300);
    }, c.antiAfk * 1000));
    applyRepeat(s);
    if (c.joinMessage) s.timers.push(setTimeout(() => bot.chat(c.joinMessage), 3000));
    update();
  });
  bot.on('messagestr', text => log(s, text));
  bot.on('health', update);
  bot.on('heldItemChanged', update);
  bot.once('spawn', () => bot.inventory?.on('updateSlot', update));
  bot.on('kicked', reason => log(s, `Kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`));
  bot.on('error', e => log(s, `Error: ${e.message}`));
  bot.on('end', reason => {
    clearTimers(s);
    closeView(s);
    s.bot = null;
    if (bots.get(c.username) !== s) return;
    s.state = c.reconnect ? 'waiting' : 'offline';
    log(s, `Disconnected (${reason})${c.reconnect ? ', retrying in 30 seconds' : ''}`);
    if (c.reconnect) s.retry = setTimeout(() => connect(s), 30000);
    update();
  });
}

function stop(name) {
  const s = bots.get(name);
  if (!s) return;
  bots.delete(name);
  clearTimeout(s.retry);
  clearTimers(s);
  closeView(s);
  s.bot?.end();
  update();
}

const actions = {
  start(b) {
    const username = String(b.username || '').trim();
    const host = String(b.host || '').trim();
    if (!username || !host) throw new Error('Enter a username and a server address.');
    stop(username);
    const seconds = v => (Number(v) > 0 ? Math.max(Number(v), 2) : 0);
    const s = {
      cfg: {
        username, host, online: !!b.online, version: String(b.version || '').trim(),
        reconnect: !!b.reconnect, antiAfk: seconds(b.antiAfk),
        joinMessage: String(b.joinMessage || '').trim().slice(0, 256),
        message: String(b.message || '').slice(0, 256), every: seconds(b.every)
      },
      state: 'connecting', repeat: b.repeatOn !== false, timers: [], sneaking: false, bot: null
    };
    bots.set(username, s);
    connect(s);
  },
  stop: b => stop(b.name),
  chat(b) {
    const s = bots.get(b.name);
    // Chat works once the server is in the play stage, even before the bot spawns.
    if (s?.bot?._client?.state !== 'play' || !s.bot.chat) throw new Error('Not ready for chat yet. Try again in a few seconds.');
    s.bot.chat(String(b.text || '').slice(0, 256));
  },
  sneak(b) {
    const s = bots.get(b.name);
    if (!s) return;
    s.sneaking = !s.sneaking;
    s.bot?.setControlState('sneak', s.sneaking);
    update();
  },
  repeat(b) {
    const s = bots.get(b.name);
    if (!s) return;
    const was = s.repeat;
    s.repeat = typeof b.on === 'boolean' ? b.on : !s.repeat;
    // The form button also sends the current text and interval.
    if (typeof b.message === 'string') s.cfg.message = b.message.slice(0, 256);
    if (b.every !== undefined) s.cfg.every = Number(b.every) > 0 ? Math.max(Number(b.every), 2) : 0;
    applyRepeat(s);
    if (!was && s.repeat && s.repeatTimer && s.state === 'online') sendRepeat(s); // first one right away
    log(s, `Repeating message ${s.repeat ? 'on' : 'off'}`);
    update();
  },
  control(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') return;
    s.manualUntil = Date.now() + 60000;
    if (['forward', 'back', 'left', 'right', 'jump', 'sprint'].includes(b.key)) s.bot.setControlState(b.key, !!b.on);
  },
  release(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') return;
    s.bot.clearControlStates();
    if (s.sneaking) s.bot.setControlState('sneak', true);
  },
  async look(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') return;
    s.manualUntil = Date.now() + 60000;
    const { yaw, pitch } = s.bot.entity;
    const next = Math.max(-1.5, Math.min(1.5, pitch + (Number(b.pitch) || 0)));
    await s.bot.look(yaw + (Number(b.yaw) || 0), next, true);
  },
  async act(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') return;
    const bot = s.bot;
    s.manualUntil = Date.now() + 60000;
    if (b.type === 'hit') {
      const entity = bot.entityAtCursor(3.5);
      if (entity) return bot.attack(entity);
      const block = bot.blockAtCursor(4.5);
      if (block && bot.canDigBlock(block)) return bot.dig(block, 'ignore');
      bot.swingArm('right');
    } else if (b.type === 'use') {
      const block = bot.blockAtCursor(4.5);
      if (block) return bot.activateBlock(block);
      bot.activateItem();
    } else if (Number.isInteger(b.slot) && b.slot >= 0 && b.slot < 9) {
      bot.setQuickBarSlot(b.slot);
    }
  },
  view3d(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') throw new Error('The 3D view needs the bot to be online.');
    if (s.viewPort) closeView(s);
    else {
      const { mineflayer: startViewer } = require('prismarine-viewer');
      const used = new Set([...bots.values()].map(x => x.viewPort));
      let port = 3007;
      while (used.has(port) || port === PORT) port++;
      startViewer(s.bot, { port, firstPerson: true, viewDistance: 4 });
      s.viewPort = port;
    }
    update();
  },
  async drop(b) {
    const s = bots.get(b.name);
    if (s?.state !== 'online') throw new Error('That bot is not online.');
    for (const item of s.bot.inventory.items()) await s.bot.tossStack(item);
    log(s, 'Dropped all items');
  }
};

function allowed(req) {
  if (PASSWORD) {
    const given = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString();
    return given.slice(given.indexOf(':') + 1) === PASSWORD;
  }
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '');
}

http.createServer((req, res) => {
  if (!allowed(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="AFK"' });
    return res.end('Sign in required');
  }
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'public/index.html')).pipe(res);
  }
  const asset = { '/manifest.json': 'application/manifest+json', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png' };
  if (req.method === 'GET' && Object.hasOwn(asset, req.url)) {
    res.writeHead(200, { 'Content-Type': asset[req.url] });
    return fs.createReadStream(path.join(__dirname, 'public', req.url)).pipe(res);
  }
  if (req.method === 'GET' && req.url === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return update();
  }
  const name = req.url.slice(5);
  // Requiring JSON stops other websites from posting commands to the panel.
  if (req.method !== 'POST' || !req.url.startsWith('/api/') || !Object.hasOwn(actions, name)
      || req.headers['content-type'] !== 'application/json') {
    res.writeHead(404);
    return res.end();
  }
  let body = '';
  req.on('data', d => { body += d; if (body.length > 1e4) req.destroy(); });
  req.on('end', async () => {
    try {
      await actions[name](JSON.parse(body));
      res.writeHead(204).end();
    } catch (e) {
      res.writeHead(400).end(e.message);
    }
  });
}).listen(PORT, HOST, () => console.log(`Open http://localhost:${PORT}`));
