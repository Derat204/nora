// Сервер комнат для «Нора: Крысиный рубеж».
// Игра хост-авторитарная: хост считает бой и шлёт снимки (snapshot), гости шлют ввод (input).
// Сервер только раздаёт файлы игры и пересылает сообщения внутри комнаты.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MAX_PLAYERS = 4;
const MAX_ROOMS = 300;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const fileCache = new Map();

function loadFile(file) {
  if (fileCache.has(file)) return fileCache.get(file);
  let entry = null;
  try {
    const raw = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    const compressible = ['.html', '.js', '.css', '.svg', '.json'].includes(ext);
    entry = { type: MIME[ext] || 'application/octet-stream', raw, gz: compressible ? zlib.gzipSync(raw, { level: 9 }) : null };
  } catch { entry = null; }
  fileCache.set(file, entry);
  return entry;
}

const server = http.createServer((req, res) => {
  let url = '/';
  try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch {}
  if (url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (req.method === 'POST' && url === '/api/log') { res.writeHead(204); return res.end(); }
  if (url.endsWith('/')) url += 'index.html';
  const file = path.normalize(path.join(PUBLIC, url));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  const entry = loadFile(file);
  if (!entry) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
  const headers = { 'content-type': entry.type, 'cache-control': 'no-cache', vary: 'accept-encoding' };
  if (entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(entry.gz);
  }
  res.writeHead(200, headers);
  res.end(entry.raw);
});

// ---------- комнаты ----------
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
let nextId = 1;

function makeCode() {
  for (let i = 0; i < 50; i += 1) {
    let c = '';
    for (let j = 0; j < 6; j += 1) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const cleanName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 20) || 'Крыса';
const cleanSkin = (v) => (/^[a-z0-9_-]{1,24}$/i.test(String(v)) ? String(v) : 'rat');
const send = (c, msg) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(msg)); };
const lobbyList = (room) => [...room.clients.values()].map((c) => ({ id: c.id, name: c.name, skin: c.skin, host: c === room.host }));
const broadcast = (room, msg, except) => { for (const c of room.clients.values()) if (c !== except) send(c, msg); };

function createRoom(client, msg) {
  if (rooms.size >= MAX_ROOMS) return send(client, { type: 'error', message: 'Сервер переполнен, попробуй позже' });
  const code = makeCode();
  if (!code) return send(client, { type: 'error', message: 'Не удалось создать комнату' });
  const room = { code, mode: msg.mode === 'dota' ? 'dota' : 'normal', host: client, clients: new Map(), started: false };
  client.name = cleanName(msg.name);
  client.room = room;
  room.clients.set(client.id, client);
  rooms.set(code, room);
  send(client, { type: 'welcome', ticket: { token: client.id, code, host: true, mode: room.mode, name: client.name, playerId: client.id }, players: lobbyList(room) });
}

function joinRoom(client, msg) {
  const room = rooms.get(String(msg.code ?? '').trim().toUpperCase());
  if (!room) return send(client, { type: 'error', message: 'Комната не найдена' });
  if (room.started) return send(client, { type: 'error', message: 'Забег уже начался' });
  if (room.clients.size >= MAX_PLAYERS) return send(client, { type: 'error', message: 'Комната заполнена (4/4)' });
  client.name = cleanName(msg.name);
  client.room = room;
  room.clients.set(client.id, client);
  send(client, { type: 'welcome', ticket: { token: client.id, code: room.code, host: false, mode: room.mode, name: client.name, playerId: client.id }, players: lobbyList(room) });
  broadcast(room, { type: 'lobby', players: lobbyList(room) }, client);
}

function leaveRoom(client) {
  const room = client.room;
  if (!room) return;
  client.room = null;
  room.clients.delete(client.id);
  if (client === room.host) {
    rooms.delete(room.code);
    for (const c of room.clients.values()) { send(c, { type: 'host-left' }); c.room = null; c.ws.close(1000, 'host-left'); }
    room.clients.clear();
    return;
  }
  broadcast(room, { type: 'player-left', playerId: client.id });
  if (!room.started) broadcast(room, { type: 'lobby', players: lobbyList(room) });
}

function handle(client, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (!client.room) {
    if (msg.type === 'create') createRoom(client, msg);
    else if (msg.type === 'join') joinRoom(client, msg);
    return;
  }
  const room = client.room;
  const isHost = client === room.host;
  switch (msg.type) {
    case 'skin':
      client.skin = cleanSkin(msg.skin);
      if (!room.started) broadcast(room, { type: 'lobby', players: lobbyList(room) });
      break;
    case 'start':
      if (!isHost) return;
      room.started = true;
      broadcast(room, { type: 'start', mode: room.mode });
      break;
    case 'input':
      if (!isHost && msg.input && typeof msg.input === 'object') send(room.host, { type: 'input', playerId: client.id, input: msg.input });
      break;
    case 'snapshot':
      if (isHost && msg.snapshot) broadcast(room, { type: 'snapshot', snapshot: msg.snapshot }, client);
      break;
    case 'ping': send(client, { type: 'pong', t: msg.t }); break;
    default: break; // всё лишнее игнорируем
  }
}

// Пересылка гостям. Если у гостя забилась очередь (плохая связь), этот снимок ему пропускаем,
// чтобы задержка не накапливалась: гость просто получит следующий, свежий.
function relay(room, data, isBinary, except) {
  for (const c of room.clients.values()) {
    if (c === except || c.ws.readyState !== 1) continue;
    if (c.ws.bufferedAmount > 262144) continue;
    c.ws.send(data, { binary: isBinary });
  }
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });
const clients = new Set();
wss.on('connection', (ws) => {
  const client = { ws, id: 'p' + nextId++, name: 'Крыса', skin: 'rat', room: null, alive: true, count: 0 };
  clients.add(client);
  ws.on('pong', () => { client.alive = true; });
  ws.on('message', (data, isBinary) => {
    if (++client.count > 400) return; // больше 400 сообщений в секунду не обрабатываем
    const room = client.room;
    // Снимки игры (самые тяжёлые сообщения) пересылаем как есть, без разбора и пересборки.
    if (isBinary) {
      if (room && client === room.host) relay(room, data, true, client);
      return;
    }
    if (data.length > 20 && data[0] === 123 && data.toString('latin1', 0, 18) === '{"type":"snapshot"') {
      if (room && client === room.host) relay(room, data, false, client);
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    handle(client, msg);
  });
  ws.on('close', () => { clients.delete(client); leaveRoom(client); });
  ws.on('error', () => {});
});
// раз в секунду сбрасываем счётчик сообщений
setInterval(() => { for (const c of clients) c.count = 0; }, 1000);
// раз в 25 секунд проверяем, что клиент жив (это же не даёт хостингу закрыть «молчащее» соединение)
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    c.ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Нора: сервер запущен на порту ${PORT}`));
