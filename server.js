// Запуск: node server.js   (нужен Node 18+, зависимостей нет)
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
// Каких сайтов пускать к API, через запятую. Например: https://my-site.com,https://my-site.web.app
// Пусто = только тот же адрес (CORS выключен).
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

// ---------- Roblox ----------
const UA = { 'User-Agent': 'rbx-site/1.0', 'Accept': 'application/json' };
async function rbx(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...UA, ...(opts.headers || {}) } });
  if (r.status === 429) throw Object.assign(new Error('Roblox rate limit'), { code: 429 });
  if (!r.ok) throw Object.assign(new Error('Roblox ' + r.status), { code: 502 });
  return r.json();
}
const cache = new Map();                       // простой кэш с TTL
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  const val = await fn();
  cache.set(key, { val, exp: Date.now() + ttlMs });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return val;
}

const getUser = name => cached('u:' + name.toLowerCase(), 60_000, async () => {
  const d = await rbx('https://users.roblox.com/v1/usernames/users', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: true })
  });
  const u = d.data && d.data[0];
  if (!u) return null;
  let avatarUrl = null;
  try {
    const t = await rbx(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${u.id}&size=150x150&format=Png&isCircular=true`);
    avatarUrl = t.data && t.data[0] && t.data[0].imageUrl;
  } catch {}
  return { id: u.id, name: u.name, displayName: u.displayName, avatarUrl };
});

const getGames = uid => cached('g:' + uid, 30_000, async () => {
  const d = await rbx(`https://games.roblox.com/v2/users/${uid}/games?accessFilter=Public&limit=50&sortOrder=Asc`);
  return (d.data || []).map(g => ({ id: g.id, name: g.name, rootPlace: { id: g.rootPlace && g.rootPlace.id } }));
});

async function getPasses(uni) {                // без кэша: «Перепроверить» должен видеть свежие данные
  try {
    const d = await rbx(`https://apis.roblox.com/game-passes/v1/universes/${uni}/game-passes?passView=Full&pageSize=100`);
    return (d.gamePasses || []).map(p => ({
      id: p.id ?? p.gamePassId, name: p.name ?? p.displayName,
      price: p.price ?? (p.priceInformation && p.priceInformation.defaultPriceInRobux) ?? null }));
  } catch {
    const d = await rbx(`https://games.roblox.com/v1/games/${uni}/game-passes?limit=100&sortOrder=Asc`);
    return (d.data || []).map(p => ({ id: p.id, name: p.name, price: p.price ?? null }));
  }
}

// ---------- лимит запросов (по IP) ----------
const hits = new Map();
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60_000);
  a.push(now); hits.set(ip, a);
  return a.length > 60;                        // 60 запросов в минуту с одного IP
}

// ---------- HTTP ----------
let corsHeaders = {};
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders }); res.end(JSON.stringify(obj)); };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const origin = req.headers.origin;
  corsHeaders = (origin && ALLOWED.includes(origin)) ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...corsHeaders, 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      if (limited(ip)) return send(res, 429, { error: 'Слишком много запросов, подожди минуту' });
      let m;
      if (url.pathname === '/api/user') {
        const name = (url.searchParams.get('username') || '').trim();
        if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return send(res, 400, { error: 'Некорректный ник' });
        const u = await getUser(name);
        return u ? send(res, 200, u) : send(res, 404, { error: 'Не найден' });
      }
      if ((m = url.pathname.match(/^\/api\/games\/(\d{1,15})$/))) return send(res, 200, await getGames(m[1]));
      if ((m = url.pathname.match(/^\/api\/passes\/(\d{1,15})$/))) return send(res, 200, await getPasses(m[1]));
      return send(res, 404, { error: 'Нет такого метода' });
    }
    // статика: только index.html
    const file = path.join(__dirname, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(__dirname) || !fs.existsSync(file) || fs.statSync(file).isDirectory() || file.endsWith('server.js'))
      return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e.message);
    send(res, e.code === 429 ? 503 : 502, { error: 'Roblox сейчас недоступен, попробуй позже' });
  }
}).listen(PORT, () => console.log('http://localhost:' + PORT));
