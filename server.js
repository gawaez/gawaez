import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const VENDOR = join(ROOT, 'node_modules', 'livekit-client', 'dist', 'livekit-client.esm.mjs');

// ---- تحميل ملف .env بدون أي مكتبة خارجية ----
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

const CFG = {
  url: (process.env.LIVEKIT_URL || '').trim(),
  key: (process.env.LIVEKIT_API_KEY || '').trim(),
  secret: (process.env.LIVEKIT_API_SECRET || '').trim(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  drawPrize: (process.env.DRAW_PRIZE || '10,000 EGP').trim(),
  drawDate: (process.env.DRAW_DATE || '').trim(),
  winnersInfo: (process.env.WINNERS_INFO || '').trim(),
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
};
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const configured = !!(CFG.url && CFG.key && CFG.secret && CFG.adminPassword);

const sessions = new Map(); // joinId -> {room, identity, name, createdAt}
const listeners = new Map(); // joinId -> {room, identity, name, res}
const entries = new Map(); // room -> Map(entryId -> {name, at, entryNo})
const MAX_ENTRIES_PER_ROOM = 5000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

function validRoom(r) {
  return typeof r === 'string' && /^[a-zA-Z0-9-]{4,64}$/.test(r);
}

// الكود ممكن ييجي كود بس، أو لينك كامل، أو آخر جزء من اللينك - بناخد آخر جزء
function normRoom(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try { s = new URL(s).pathname; } catch { /* */ }
  }
  const parts = s.split('/').filter(Boolean);
  if (parts.length) s = parts[parts.length - 1];
  return s;
}

// تاريخ السحب بيتكتب زي ما هو في الإعدادات، ولو مش متظبط بنقول «هيتعلن»
function dateText(raw) {
  if (!raw) return 'to be announced';
  const d = new Date(raw + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function drawInfo() {
  return {
    prize: CFG.drawPrize,
    dateText: dateText(CFG.drawDate),
    winnersText: CFG.winnersInfo || 'by the organiser',
  };
}

function countEntries(room) {
  const m = entries.get(room);
  return m ? m.size : 0;
}

function newRoomId() {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return 'room-' + s;
}

// ---- جلسة المشرف: كوكي موقّع ----
function signSession(expMs) {
  const payload = String(expMs);
  const sig = createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return payload + '.' + sig;
}

function isAdmin(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)jz_admin=([^;]+)/);
  if (!m) return false;
  const [payload, sig] = decodeURIComponent(m[1]).split('.');
  if (!payload || !sig) return false;
  const expect = createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  return Number(payload) > Date.now();
}

function origin(req) {
  if (CFG.publicUrl) return CFG.publicUrl;
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + CFG.port);
  return proto + '://' + host;
}

// ---- توكن LiveKit: JWT موقّع بـ HS256، من غير أي مكتبة خارجية ----
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signJwt(payload) {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const data = head + '.' + body;
  const sig = b64url(createHmac('sha256', CFG.secret).update(data).digest());
  return data + '.' + sig;
}

function accessToken(identity, name, video) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    iss: CFG.key,
    sub: identity,
    nbf: now - 10,
    exp: now + 6 * 3600,
    name,
    video,
  });
}

// الشخص اللي فتح اللينك: بينشر كاميرا وميك بس. مش بيشوف ولا بيسمع حد، ومش بيبعت رسايل.
async function userToken(room, identity, name) {
  return accessToken(identity, name, {
    roomJoin: true,
    room,
    canPublish: true,
    canSubscribe: false,
    canPublishData: false,
  });
}

// المشرف: بيشوف ويسمع بس. مش بينشر كاميرا ولا ميك.
async function adminToken(room) {
  return accessToken('admin', 'المشرف', {
    roomJoin: true,
    room,
    roomAdmin: true,
    canPublish: false,
    canSubscribe: true,
    canPublishData: true,
  });
}

function pushMessage(room, text, target) {
  const payload = JSON.stringify({ text, at: Date.now(), target: target || null });
  let sent = 0;
  for (const l of listeners.values()) {
    if (l.room !== room) continue;
    if (target && l.identity !== target) continue;
    try {
      l.res.write('data: ' + payload + '\n\n');
      sent++;
    } catch {
      /* اتصال مقطوع */
    }
  }
  return sent;
}

async function serveFile(res, filePath) {
  try {
    const buf = readFileSync(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
    return true;
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const method = req.method || 'GET';

  try {
    // ---- صفحات ----
    if (method === 'GET' && (path === '/' || path === '/admin')) {
      if (!(await serveFile(res, join(PUBLIC, 'admin.html')))) json(res, 404, { error: 'الصفحة مش موجودة' });
      return;
    }
    if (method === 'GET' && path === '/vendor/livekit-client.esm.mjs') {
      if (!(await serveFile(res, VENDOR))) json(res, 500, { error: 'مكتبة العميل مش موجودة. شغّل npm install' });
      return;
    }
    // ربط تطبيق الأندرويد بالدومين (App Links)
    if (method === 'GET' && path === '/.well-known/assetlinks.json') {
      try {
        const buf = readFileSync(join(PUBLIC, '.well-known', 'assetlinks.json'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
        res.end(buf);
      } catch {
        json(res, 404, { error: 'not found' });
      }
      return;
    }

    // تطبيق الأندرويد: تحميل مباشر
    if (method === 'GET' && (path === '/app/jawaez.apk' || path === '/app/')) {
      try {
        const buf = readFileSync(join(PUBLIC, 'app', 'jawaez.apk'));
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="jawaez.apk"',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(buf);
      } catch {
        json(res, 404, { error: 'الملف مش موجود' });
      }
      return;
    }

    // لينك الشخص: صفحة تحميل التطبيق، والويب على /w/<code>/web
    if (method === 'GET' && path.startsWith('/w/')) {
      const isWeb = /^\/w\/[^/]+\/web\/?$/.test(path);
      const file = isWeb ? 'watch.html' : 'download.html';
      if (!(await serveFile(res, join(PUBLIC, file)))) json(res, 404, { error: 'الصفحة مش موجودة' });
      return;
    }
    if (method === 'GET' && /^\/(style\.css|watch\.js|admin\.js|favicon\.ico)$/.test(path)) {
      if (!(await serveFile(res, join(PUBLIC, path.slice(1))))) json(res, 404, { error: 'مش موجود' });
      return;
    }

    // ---- حالة الإعداد ----
    if (method === 'GET' && path === '/api/health') {
      json(res, 200, { ok: true, configured });
      return;
    }
    if (path.startsWith('/api/') && !configured) {
      json(res, 503, { error: 'الإعدادات ناقصة: لازم تحط مفاتيح LiveKit وكلمة السر في ملف .env الأول.', code: 'not_configured' });
      return;
    }

    // ---- دخول المشرف ----
    if (method === 'POST' && path === '/api/admin/login') {
      const body = await readBody(req);
      const pass = String(body.password || '');
      const a = Buffer.from(pass);
      const b = Buffer.from(CFG.adminPassword);
      const ok = a.length === b.length && timingSafeEqual(a, b);
      if (!ok) {
        json(res, 401, { error: 'كلمة السر غلط' });
        return;
      }
      const exp = Date.now() + 12 * 3600 * 1000;
      res.setHeader('Set-Cookie', 'jz_admin=' + encodeURIComponent(signSession(exp)) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 12 * 3600);
      json(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && path === '/api/admin/me') {
      json(res, 200, { admin: isAdmin(req) });
      return;
    }

    if (method === 'POST' && path === '/api/admin/logout') {
      res.setHeader('Set-Cookie', 'jz_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      json(res, 200, { ok: true });
      return;
    }

    // ---- توليد لينك ----
    if (method === 'POST' && path === '/api/admin/link') {
      if (!isAdmin(req)) {
        json(res, 401, { error: 'مش مسجل دخول' });
        return;
      }
      const body = await readBody(req);
      const room = validRoom(body.room) ? normRoom(body.room) : newRoomId();
      json(res, 200, { room, link: origin(req) + '/w/' + room });
      return;
    }

    // ---- توكن المشرف ----
    if (method === 'POST' && path === '/api/admin/token') {
      if (!isAdmin(req)) {
        json(res, 401, { error: 'مش مسجل دخول' });
        return;
      }
      const body = await readBody(req);
      const room = normRoom(body.room);
      if (!validRoom(room)) {
        json(res, 400, { error: 'اسم الغرفة غلط' });
        return;
      }
      json(res, 200, { token: await adminToken(room), wsUrl: CFG.url, room });
      return;
    }

    // ---- إرسال رسالة ----
    if (method === 'POST' && path === '/api/admin/message') {
      if (!isAdmin(req)) {
        json(res, 401, { error: 'مش مسجل دخول' });
        return;
      }
      const body = await readBody(req);
      const room = normRoom(body.room);
      const text = String(body.text || '').trim().slice(0, 500);
      const target = body.target ? String(body.target) : null;
      if (!validRoom(room) || !text) {
        json(res, 400, { error: 'الرسالة فاضية' });
        return;
      }
      const sent = pushMessage(room, text, target);
      json(res, 200, { sent });
      return;
    }

    // ---- عدد اللي فاتحين اللينك ----
    if (method === 'GET' && path === '/api/admin/stats') {
      if (!isAdmin(req)) {
        json(res, 401, { error: 'مش مسجل دخول' });
        return;
      }
      const room = normRoom(url.searchParams.get('code') || url.searchParams.get('room'));
      let n = 0;
      for (const l of listeners.values()) if (l.room === room) n++;
      json(res, 200, { viewers: n, entries: countEntries(room) });
      return;
    }

    // ---- بيانات السحب (السعر والتاريخ ومكان إعلان الفايزين) ----
    if (method === 'GET' && path === '/api/draw') {
      const room = normRoom(url.searchParams.get('code') || url.searchParams.get('room'));
      json(res, 200, Object.assign(drawInfo(), { entries: validRoom(room) ? countEntries(room) : 0 }));
      return;
    }

    // ---- الدخول في السحب (من غير كاميرا خالص) ----
    if (method === 'POST' && path === '/api/enter') {
      const body = await readBody(req);
      const room = normRoom(body.room);
      const name = String(body.name || '').trim().slice(0, 60);
      if (!validRoom(room)) {
        json(res, 400, { error: 'اللينك مش صحيح', code: 'bad_link' });
        return;
      }
      if (!name) {
        json(res, 400, { error: 'الاسم مطلوب', code: 'name_required' });
        return;
      }
      let m = entries.get(room);
      if (!m) {
        m = new Map();
        entries.set(room, m);
      }
      if (m.size >= MAX_ENTRIES_PER_ROOM) {
        json(res, 429, { error: 'الغرفة مليانة', code: 'room_full' });
        return;
      }
      const entryId = randomBytes(6).toString('hex');
      const entryNo = m.size + 1;
      m.set(entryId, { name, at: Date.now(), entryNo });
      json(res, 200, Object.assign({ ok: true, entryId, entryNo }, drawInfo()));
      return;
    }

    // ---- انضمام الشخص اللي فتح اللينك ----
    if (method === 'GET' && path === '/api/join') {
      const room = normRoom(url.searchParams.get('code') || url.searchParams.get('room'));
      if (!validRoom(room)) {
        json(res, 400, { error: 'اللينك مش صحيح', code: 'bad_link' });
        return;
      }
      const joinId = randomBytes(6).toString('hex');
      const identity = 'u-' + joinId;
      const name = String(url.searchParams.get('name') || '').trim().slice(0, 40) || 'زائر-' + joinId.slice(0, 4);
      sessions.set(joinId, { room, identity, name, createdAt: Date.now() });
      json(res, 200, { token: await userToken(room, identity, name), wsUrl: CFG.url, joinId, identity, name });
      return;
    }

    // ---- قناة الرسايل للشخص (SSE) ----
    if (method === 'GET' && path === '/api/events') {
      const sid = url.searchParams.get('sid') || '';
      const s = sessions.get(sid);
      if (!s) {
        json(res, 403, { error: 'الجلسة مش معروفة' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      listeners.set(sid, { room: s.room, identity: s.identity, name: s.name, res });
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* */
        }
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        listeners.delete(sid);
      });
      return;
    }

    json(res, 404, { error: 'مش موجود' });
  } catch (err) {
    json(res, 500, { error: 'حصل خطأ في السيرفر', code: 'server_error' });
  }
});

setInterval(() => {
  const cut = Date.now() - 12 * 3600 * 1000;
  for (const [id, s] of sessions) if (s.createdAt < cut) sessions.delete(id);
}, 3600 * 1000).unref?.();

server.listen(CFG.port, () => {
  console.log('جوائز شغال على البورت ' + CFG.port);
  if (!configured) console.log('تنبيه: الإعدادات ناقصة. املأ ملف .env قبل ما تبدأ.');
});
