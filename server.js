// Запуск: node server.js   (Node 18+; для заказов и ленты нужен firebase-admin — npm install)
const http = require('http'), fs = require('fs'), path = require('path');

const PORT = process.env.PORT || 3000;
const APP_ID = 'rbx-dashboard';                       // тот же, что в index.html
const FEE = 0.30, MIN_AMOUNT = 10, MAX_AMOUNT = 50000;
const priceFor = n => Math.ceil(n / (1 - FEE));
// Каких сайтов пускать к API (через запятую). Пусто = только тот же адрес.
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
// off  = заказы не принимаются (оплата не подключена)  <- по умолчанию
// test = заказы принимаются без оплаты (только для проверки!)
const PAYMENT_MODE = process.env.PAYMENT_MODE || 'off';

// ---------- Firebase (на сервере, ключ не попадает в браузер) ----------
let admin = null, db = null;
function initFirebase() {
  if (db) return db;
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_B64) raw = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
  if (!raw) return null;
  try {
    // Если ключ вставили с настоящими переносами строк внутри private_key — чиним.
    raw = raw.replace(/("private_key"\s*:\s*")([\s\S]*?)(")/, (m, a, b, c) => a + b.replace(/\r?\n/g, '\\n') + c);
    admin = require('firebase-admin');
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
    db = admin.firestore();
  } catch (e) { console.error('Firebase init:', e.message); admin = null; }
  return db;
}

// ---------- Roblox ----------
const UA = { 'User-Agent': 'rbx-site/1.0', 'Accept': 'application/json' };
async function rbx(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...UA, ...(opts.headers || {}) } });
  if (r.status === 429) throw Object.assign(new Error('Roblox rate limit'), { status: 503 });
  if (!r.ok) throw Object.assign(new Error('Roblox ' + r.status), { status: 502 });
  return r.json();
}
const cache = new Map();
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
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }) });
  const u = d.data && d.data[0];
  if (!u) return null;
  let avatarUrl = null;
  try {
    const t = await rbx(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${u.id}&size=150x150&format=Png&isCircular=true`);
    avatarUrl = t.data && t.data[0] && t.data[0].imageUrl;
  } catch {}
  return { id: u.id, name: u.name, displayName: u.displayName, avatarUrl };
});
const okImg = u => (typeof u === 'string' && /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(u)) ? u : null;
// Иконки плейсов (kind='game', по universeId) и геймпассов (kind='pass'). Ошибка тут не ломает заказ: просто без картинок.
async function thumbs(kind, ids) {
  if (!ids.length) return {};
  const list = ids.slice(0, 100).join(',');
  const url = kind === 'game'
    ? `https://thumbnails.roblox.com/v1/games/icons?universeIds=${list}&returnPolicy=PlaceHolder&size=128x128&format=Png&isCircular=false`
    : `https://thumbnails.roblox.com/v1/game-passes?gamePassIds=${list}&size=150x150&format=Png&isCircular=false`;
  try {
    const d = await rbx(url), m = {};
    (d.data || []).forEach(x => { m[x.targetId] = okImg(x.imageUrl); });
    return m;
  } catch { return {}; }
}

const getGames = uid => cached('g:' + uid, 30_000, async () => {
  const d = await rbx(`https://games.roblox.com/v2/users/${uid}/games?accessFilter=Public&limit=50&sortOrder=Asc`);
  const list = (d.data || []).map(g => ({ id: g.id, name: g.name, rootPlace: { id: g.rootPlace && g.rootPlace.id } }));
  const t = await thumbs('game', list.map(g => g.id));
  return list.map(g => ({ ...g, iconUrl: t[g.id] || null }));
});
async function getPasses(uni) {                        // без кэша: перепроверка должна видеть свежее
  const list = await getPassesRaw(uni);
  const t = await thumbs('pass', list.map(p => p.id));
  return list.map(p => ({ ...p, iconUrl: t[p.id] || null }));
}
async function getPassesRaw(uni) {
  try {
    const d = await rbx(`https://apis.roblox.com/game-passes/v1/universes/${uni}/game-passes?passView=Full&pageSize=100`);
    return (d.gamePasses || []).map(p => ({ id: p.id ?? p.gamePassId, name: p.name ?? p.displayName,
      price: p.price ?? (p.priceInformation && p.priceInformation.defaultPriceInRobux) ?? null }));
  } catch {
    const d = await rbx(`https://games.roblox.com/v1/games/${uni}/game-passes?limit=100&sortOrder=Asc`);
    return (d.data || []).map(p => ({ id: p.id, name: p.name, price: p.price ?? null }));
  }
}

// Региональные (управляемые) цены: у такого геймпасса покупатель из другой страны платит меньше,
// и продавец получает меньше R$, чем рассчитано. Возвращает 'on' | 'off' | 'unknown'.
async function passRegional(id) {
  try {
    const d = await rbx(`https://apis.roblox.com/game-passes/v1/game-passes/${id}/details`);
    if (!Array.isArray(d.enabledFeatures)) return 'unknown';
    return d.enabledFeatures.some(x => /regional|managed/i.test(String(x))) ? 'on' : 'off';
  } catch { return 'unknown'; }
}
// Список геймпассов + статус региональных цен только у тех, чья цена равна нужной (не больше 5 запросов).
async function getPassesChecked(uni, price) {
  const list = await getPasses(uni);
  if (price > 0) {
    const cands = list.filter(p => p.price === price).slice(0, 5);
    await Promise.all(cands.map(async p => { p.regional = await passRegional(p.id); }));
  }
  return list;
}

// ---------- Живая лента: только реальные выполненные заказы ----------
const mask = n => String(n).slice(0, 2) + '***';
const getFeed = () => cached('feed', 60_000, async () => {
  const d = initFirebase();
  if (!d) return [];
  // Firestore может один раз попросить создать индекс — ссылка будет в логах Render.
  const snap = await d.collectionGroup('transactions').where('status', '==', 'Выполнено').limit(50).get();
  const items = [];
  snap.forEach(doc => {
    if (!doc.ref.path.startsWith(`artifacts/${APP_ID}/`)) return;
    const x = doc.data();
    if (!x.targetUser || x.targetUser === 'ПРОМОКОД' || !(x.amount > 0)) return;
    const t = x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : 0;
    items.push({ name: mask(x.targetUser), amount: x.amount, t });
  });
  items.sort((a, b) => b.t - a.t);
  return items.slice(0, 15).map(({ name, amount }) => ({ name, amount }));
});

// ---------- Заказ: всё проверяется на сервере ----------
const httpErr = (status, message) => Object.assign(new Error(message), { status });
// Сюда подключается реальная оплата (проверка платежа пользователя).
async function verifyPayment(uid, info) {
  if (PAYMENT_MODE === 'test') return true;
  return false;
}
async function createOrder(req, body) {
  const d = initFirebase();
  if (!d) throw httpErr(503, 'Сервер заказов не настроен');
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) throw httpErr(401, 'Нужно войти в аккаунт');
  let decoded;
  try { decoded = await admin.auth().verifyIdToken(m[1]); } catch { throw httpErr(401, 'Сессия устарела, войди заново'); }

  const username = String(body.username || '');
  const amount = Number(body.amount), gamepassId = Number(body.gamepassId), universeId = String(body.universeId || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw httpErr(400, 'Некорректный ник');
  if (!Number.isInteger(amount) || amount < MIN_AMOUNT || amount > MAX_AMOUNT) throw httpErr(400, `Сумма от ${MIN_AMOUNT} до ${MAX_AMOUNT} R$`);
  if (!/^\d{1,15}$/.test(universeId) || !Number.isInteger(gamepassId) || gamepassId <= 0) throw httpErr(400, 'Некорректные данные заказа');

  const user = await getUser(username);                           // id берём у Roblox, а не от клиента
  if (!user) throw httpErr(404, 'Такого ника нет в Roblox');
  const game = (await getGames(user.id)).find(g => String(g.id) === universeId);
  if (!game) throw httpErr(403, 'Этот плейс не принадлежит указанному аккаунту');
  const price = priceFor(amount);
  const pass = (await getPasses(universeId)).find(p => Number(p.id) === gamepassId);
  if (!pass) throw httpErr(404, 'Геймпасс не найден');
  if (pass.price !== price) throw httpErr(409, `Цена геймпасса должна быть ${price} R$. Перепроверь геймпасс.`);
  const reg = await passRegional(gamepassId);
  if (reg === 'on') throw httpErr(409, 'У геймпасса включены региональные цены. Отключи их (Creator Hub → Монетизация → Геймпассы → Отключить управляемые цены) и перепроверь.');
  if (reg === 'unknown' && body.regionalOffConfirmed !== true) throw httpErr(409, 'Подтверди, что региональные цены у геймпасса выключены.');

  const col = d.collection('artifacts').doc(APP_ID).collection('users').doc(decoded.uid).collection('transactions');
  const dup = await col.where('gamepassId', '==', gamepassId).where('status', '==', 'Ожидание').limit(1).get();
  if (!dup.empty) throw httpErr(409, 'Заказ с этим геймпассом уже оформлен');

  if (!(await verifyPayment(decoded.uid, { amount, price }))) throw httpErr(402, 'Оплата пока не подключена');

  const ref = await col.add({
    targetUser: user.name, robloxUserId: user.id, amount, gamepassPrice: price, gamepassId, universeId,
    placeId: game.rootPlace && game.rootPlace.id || null, avatarUrl: user.avatarUrl || null,
    status: 'Ожидание', paid: PAYMENT_MODE !== 'test', testOrder: PAYMENT_MODE === 'test',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  return { ok: true, id: ref.id };
}

// ---------- лимиты ----------
function makeLimiter(max) {
  const hits = new Map();
  return ip => { const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60_000); a.push(now); hits.set(ip, a); return a.length > max; };
}
const limitApi = makeLimiter(60), limitOrder = makeLimiter(10);

function readJson(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 4096) { reject(httpErr(413, 'Слишком большой запрос')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { reject(httpErr(400, 'Некорректный JSON')); } });
    req.on('error', reject);
  });
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const origin = req.headers.origin;
  const cors = (origin && ALLOWED.includes(origin)) ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...cors }); res.end(JSON.stringify(obj)); };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
    return res.end();
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      if (limitApi(ip)) return send(429, { error: 'Слишком много запросов, подожди минуту' });
      let m;
      if (req.method === 'POST' && url.pathname === '/api/order') {
        if (limitOrder(ip)) return send(429, { error: 'Слишком много заказов, подожди минуту' });
        return send(200, await createOrder(req, await readJson(req)));
      }
      if (req.method !== 'GET') return send(405, { error: 'Метод не поддерживается' });
      if (url.pathname === '/api/user') {
        const name = (url.searchParams.get('username') || '').trim();
        if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return send(400, { error: 'Некорректный ник' });
        const u = await getUser(name);
        return u ? send(200, u) : send(404, { error: 'Не найден' });
      }
      if (url.pathname === '/api/feed') return send(200, await getFeed());
      if ((m = url.pathname.match(/^\/api\/games\/(\d{1,15})$/))) return send(200, await getGames(m[1]));
      if ((m = url.pathname.match(/^\/api\/passes\/(\d{1,15})$/))) return send(200, await getPassesChecked(m[1], parseInt(url.searchParams.get('price')) || 0));
      return send(404, { error: 'Нет такого метода' });
    }
    const file = path.join(__dirname, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(__dirname) || !fs.existsSync(file) || fs.statSync(file).isDirectory() || /server\.js$|package(-lock)?\.json$/.test(file))
      return send(404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!e.status) console.error(e);
    send(e.status || 500, { error: e.status ? e.message : 'Ошибка сервера' });
  }
}).listen(PORT, () => console.log('http://localhost:' + PORT, '| payment:', PAYMENT_MODE, '| firebase:', (process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_B64) ? 'on' : 'off'));
