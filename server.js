'use strict';
/**
 * 扩列圈 - 安全版扩列 + 世界频道
 * Node.js 标准库实现（仅 Postgres 驱动 pg 为可选依赖）。
 * - 有 DATABASE_URL 时用 Postgres 持久化（Render 免费版必须用这个，文件系统不持久）
 * - 无 DATABASE_URL 时用本地 JSON 文件（仅供本地测试）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const DATABASE_URL = process.env.DATABASE_URL || '';

// ---------- 状态 ----------
let state = { profiles: [], likes: [], passes: [], blocks: [], reports: [], messages: [], msgReports: [] };
let pgPool = null;

async function initStorage() {
  if (DATABASE_URL) {
    let Pool;
    try { ({ Pool } = require('pg')); }
    catch (e) { console.error('已设置 DATABASE_URL 但未安装 pg 依赖，请先 npm install'); process.exit(1); }
    pgPool = new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } });
    await pgPool.query('CREATE TABLE IF NOT EXISTS kv_state (id INT PRIMARY KEY, data JSONB NOT NULL)');
    const r = await pgPool.query('SELECT data FROM kv_state WHERE id=1');
    if (r.rows.length) state = Object.assign(state, r.rows[0].data);
    console.log('存储: Postgres');
  } else {
    try { if (fs.existsSync(DATA_FILE)) state = Object.assign(state, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { console.error('读取本地数据失败，从空开始', e.message); }
    console.log('存储: 本地 JSON 文件', DATA_FILE, '（注意：Render 免费版文件系统不持久，正式部署请设置 DATABASE_URL）');
  }
}

let saveQueue = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(state);
  saveQueue = saveQueue.then(async () => {
    if (pgPool) {
      await pgPool.query('INSERT INTO kv_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data', [snapshot]);
    } else {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, snapshot);
      fs.renameSync(tmp, DATA_FILE);
    }
  }).catch(e => console.error('保存失败', e.message));
  return saveQueue;
}

// ---------- 工具 ----------
const uid = () => crypto.randomUUID();
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const now = () => Date.now();

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 512 * 1024) { reject(new Error('请求过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('JSON 格式错误')); } });
    req.on('error', reject);
  });
}

// 频率限制（内存，单实例足够）
const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const t = now();
  let arr = rateBuckets.get(key) || [];
  arr = arr.filter(x => t - x < windowMs);
  if (arr.length >= limit) { rateBuckets.set(key, arr); return false; }
  arr.push(t); rateBuckets.set(key, arr);
  return true;
}

// ---------- 内容过滤 ----------
const PROFANITY = ['傻逼','煞笔','操你','草泥马','妈的','他妈','去死','贱人','婊子','混蛋','王八蛋','滚蛋','废物','垃圾人','fuck','shit','bitch','asshole'];
const AD_WORDS = ['加微信','加我微信','扫码','二维码','代购','刷单','兼职赚钱','日赚','月入过万','免费领取','点击链接','私聊我','引流','卖号','回收','贷款','博彩','赌博','色情','约炮','裸聊'];
const PHONE_RE = /(?:\+?86[\s-]?)?1[3-9]\d{9}/;
const LONG_DIGITS_RE = /\d[\d\s-]{6,}\d/;
const URL_RE = /(https?:\/\/|www\.|[a-z0-9-]+\.(com|cn|net|org|io|xyz|top|vip|cc|me|tv|info|site|online)\b)/i;
const CONTACT_RE = /(微信|vx|v信|威信|qq|企鹅号|手机号|电话|加我|联系我)\s*[:：]?\s*[a-z0-9_-]{4,}/i;

/** 返回违规原因字符串，null 表示通过。opts.world=true 时额外查脏话/广告词 */
function checkText(text, opts = {}) {
  const t = String(text || '');
  if (PHONE_RE.test(t) || LONG_DIGITS_RE.test(t.replace(/\s/g, ''))) return '不能包含手机号或长串数字';
  if (URL_RE.test(t)) return '不能包含网址链接';
  if (CONTACT_RE.test(t)) return '不能包含微信号等联系方式';
  const lower = t.toLowerCase();
  for (const w of PROFANITY) if (lower.includes(w)) return '包含不文明用语';
  if (opts.world) for (const w of AD_WORDS) if (lower.includes(w)) return '疑似广告引流内容';
  return null;
}

// ---------- 业务辅助 ----------
const profileByToken = th => state.profiles.find(p => p.tokenHash === th) || null;
const profileById = id => state.profiles.find(p => p.id === id) || null;
const reportCount = id => new Set(state.reports.filter(r => r.targetId === id).map(r => r.fromId)).size;
const isBlockedEither = (a, b) => state.blocks.some(x => (x.fromId === a && x.targetId === b) || (x.fromId === b && x.targetId === a));
const hasLiked = (from, to) => state.likes.some(l => l.fromId === from && l.targetId === to);
const isMutual = (a, b) => hasLiked(a, b) && hasLiked(b, a);

// ---------- 小人形象与照片 ----------
const AVATAR_OPTIONS = {
  hairStyle: ['short', 'long', 'bun', 'spiky', 'curly', 'ponytail', 'bob', 'mohawk'],
  hairColor: ['#2b2118', '#5a3a22', '#8a5a2b', '#d9a441', '#e8435f', '#4a6fd9', '#7a4fd0', '#2fa36b', '#f2f2f2', '#ff8fa3'],
  skinColor: ['#ffe0c2', '#ffd3a6', '#f0b98a', '#c98a5e', '#8a5a3b', '#5e3d26'],
  clothesStyle: ['hoodie', 'tee', 'jacket', 'dress', 'sweater', 'shirt'],
  clothesColor: ['#e8435f', '#ff8a3d', '#f5c86b', '#2fa36b', '#2f9fd9', '#4a6fd9', '#7a4fd0', '#ff8fa3', '#22243a', '#ffffff'],
  accessory: ['none', 'cap', 'glasses', 'bow', 'star', 'headphones', 'sunglasses'],
  expression: ['smile', 'grin', 'wink', 'wow'],
};
const DEFAULT_AVATAR = { hairStyle: 'short', hairColor: '#2b2118', skinColor: '#ffd3a6', clothesStyle: 'hoodie', clothesColor: '#e8435f', accessory: 'none', expression: 'smile' };
function sanitizeAvatar(input, existing) {
  // 旧形象数据只有 hairStyle/hairColor/skinColor/clothesColor/accessory：
  // 先铺新版默认值再叠旧数据，缺失的 clothesStyle/expression 自动补默认，其余旧字段原样保留。
  const base = { ...DEFAULT_AVATAR };
  if (existing && typeof existing === 'object') {
    for (const k of Object.keys(AVATAR_OPTIONS)) if (AVATAR_OPTIONS[k].includes(existing[k])) base[k] = existing[k];
  }
  if (!input || typeof input !== 'object') return base;
  // 兼容可能的旧/别名字段
  const aliased = { ...input };
  if (aliased.clothesStyle === undefined && aliased.clothes !== undefined) aliased.clothesStyle = aliased.clothes;
  if (aliased.clothesStyle === undefined && aliased.outfit !== undefined) aliased.clothesStyle = aliased.outfit;
  if (aliased.expression === undefined && aliased.face !== undefined) aliased.expression = aliased.face;
  for (const k of Object.keys(AVATAR_OPTIONS)) {
    if (AVATAR_OPTIONS[k].includes(aliased[k])) base[k] = aliased[k];
  }
  return base;
}
const PHOTO_MAX_CHARS = 300 * 1024; // base64 data URL 长度上限约 300KB
/** 校验照片 data URL，返回错误字符串或 null。只允许 JPEG/PNG，校验魔数防伪造类型。 */
function checkPhoto(photo) {
  if (typeof photo !== 'string') return '照片格式不正确';
  if (photo.length > PHOTO_MAX_CHARS) return '照片太大了，请换一张小一点的（压缩后需小于 300KB）';
  const m = photo.match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return '只支持 JPG 或 PNG 照片';
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch { return '照片数据损坏'; }
  if (buf.length < 100) return '照片数据损坏';
  if (m[1] === 'jpeg' && !(buf[0] === 0xff && buf[1] === 0xd8)) return '照片格式不正确';
  if (m[1] === 'png' && !(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return '照片格式不正确';
  return null;
}

function publicCard(p, viewer) {
  const mutual = viewer && isMutual(viewer.id, p.id);
  const card = { id: p.id, nickname: p.nickname, city: p.city, tags: p.tags, intro: p.intro, active: p.active, createdAt: p.createdAt,
    avatar: sanitizeAvatar(p.avatar), hasPhoto: !!p.photo, coord: CITY_COORDS[p.city] || null };
  if (mutual) card.wechat = p.wechat; // 只有互选才显示微信号
  return card;
}

const TAGS = ['游戏','篮球','足球','健身','跑步','动漫','音乐','电影','摄影','美食','旅行','学习','英语','编程','绘画','舞蹈','羽毛球','乒乓球','骑行','钓鱼','宠物','读书','手工','棋牌'];
const CITIES = ['喀什','乌鲁木齐','北京','上海','广州','深圳','成都','杭州','武汉','西安','南京','重庆','天津','苏州','长沙','郑州','青岛','大连','厦门','昆明','哈尔滨','沈阳','济南','福州','合肥','石家庄','太原','兰州','银川','西宁','呼和浩特','南宁','贵阳','海口','拉萨','其他'];
// 城市级粗略坐标（市中心附近经纬度），只用于地球上标个大概位置：不收 GPS、不存精确位置。
// 「其他」没有坐标，不会出现在地球上。
const CITY_COORDS = {
  '喀什': [39.47, 75.99], '乌鲁木齐': [43.83, 87.62], '北京': [39.90, 116.40], '上海': [31.23, 121.47],
  '广州': [23.13, 113.26], '深圳': [22.55, 114.06], '成都': [30.57, 104.07], '杭州': [30.27, 120.15],
  '武汉': [30.59, 114.31], '西安': [34.34, 108.94], '南京': [32.06, 118.80], '重庆': [29.56, 106.55],
  '天津': [39.13, 117.20], '苏州': [31.30, 120.58], '长沙': [28.23, 112.94], '郑州': [34.75, 113.63],
  '青岛': [36.07, 120.38], '大连': [38.91, 121.61], '厦门': [24.48, 118.09], '昆明': [25.04, 102.71],
  '哈尔滨': [45.80, 126.53], '沈阳': [41.81, 123.43], '济南': [36.65, 116.99], '福州': [26.08, 119.30],
  '合肥': [31.86, 117.28], '石家庄': [38.04, 114.51], '太原': [37.87, 112.55], '兰州': [36.06, 103.83],
  '银川': [38.49, 106.23], '西宁': [36.62, 101.78], '呼和浩特': [40.84, 111.75], '南宁': [22.82, 108.37],
  '贵阳': [26.65, 106.63], '海口': [20.04, 110.32], '拉萨': [29.65, 91.10],
};

// ---------- 路由 ----------
async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  // 静态首页
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const file = path.join(__dirname, 'public', 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(file));
  }
  // 自愿打赏二维码（静态图片）
  if (req.method === 'GET' && pathname === '/donate-qr.png') {
    const file = path.join(__dirname, 'public', 'donate-qr.png');
    if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  if (pathname === '/healthz') return send(res, 200, { ok: true });
  if (!pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });

  const token = req.headers['x-device-token'] || '';
  if (!token || token.length < 16 || token.length > 128) return send(res, 401, { error: '缺少设备令牌' });
  const th = hashToken(token);
  const me = profileByToken(th);
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';
  if (!rateLimit('api:' + th, 120, 60 * 1000)) return send(res, 429, { error: '操作太频繁，请稍后再试' });

  try {
    // 元信息
    if (req.method === 'GET' && pathname === '/api/meta') return send(res, 200, { tags: TAGS, cities: CITIES, avatarOptions: AVATAR_OPTIONS, cityCoords: CITY_COORDS });

    // 我的卡
    if (req.method === 'GET' && pathname === '/api/me') {
      return send(res, 200, { profile: me ? { ...publicCard(me, null), wechat: me.wechat, photo: me.photo || null } : null });
    }

    // 查看某人的照片（点小人时才加载，发现页只返回 hasPhoto 标记，避免列表过重）
    if (req.method === 'GET' && pathname === '/api/photo') {
      if (!rateLimit('photo:' + th, 60, 60 * 1000)) return send(res, 429, { error: '操作太频繁' });
      const target = profileById(url.searchParams.get('id') || '');
      if (!target || !target.photo || !target.active || reportCount(target.id) >= 3) return send(res, 404, { error: '对方没有照片' });
      if (me && target.id !== me.id && isBlockedEither(me.id, target.id)) return send(res, 404, { error: '对方没有照片' });
      return send(res, 200, { photo: target.photo, nickname: target.nickname });
    }

    // 建卡 / 编辑
    if (req.method === 'POST' && pathname === '/api/profile') {
      if (!rateLimit('profile:' + th, 10, 60 * 1000)) return send(res, 429, { error: '操作太频繁' });
      const b = await readBody(req);
      const nickname = String(b.nickname || '').trim();
      const city = String(b.city || '').trim();
      const intro = String(b.intro || '').trim();
      const wechat = String(b.wechat || '').trim();
      const tags = Array.isArray(b.tags) ? [...new Set(b.tags.filter(t => TAGS.includes(t)))].slice(0, 6) : [];
      if (nickname.length < 1 || nickname.length > 20) return send(res, 400, { error: '昵称需为 1-20 个字' });
      if (!CITIES.includes(city)) return send(res, 400, { error: '请选择城市' });
      if (tags.length < 1) return send(res, 400, { error: '至少选 1 个兴趣标签' });
      if (intro.length > 200) return send(res, 400, { error: '自我介绍最多 200 字' });
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{5,19}$/.test(wechat) && !/^1[3-9]\d{9}$/.test(wechat)) return send(res, 400, { error: '微信号格式不正确（字母开头 6-20 位，或手机号）' });
      const bad = checkText(nickname) || checkText(intro);
      if (bad) return send(res, 400, { error: '昵称或介绍违规：' + bad });
      const avatar = sanitizeAvatar(b.avatar, me && me.avatar);
      // photo: undefined=不改动，null/''=删除照片，字符串=新照片（校验类型与大小）
      let photo = me ? (me.photo || null) : null;
      if (b.photo !== undefined) {
        if (b.photo === null || b.photo === '') photo = null;
        else {
          const photoErr = checkPhoto(b.photo);
          if (photoErr) return send(res, 400, { error: photoErr });
          photo = b.photo;
        }
      }
      if (me) {
        Object.assign(me, { nickname, city, tags, intro, wechat, avatar, photo, active: true, updatedAt: now() });
      } else {
        state.profiles.push({ id: uid(), tokenHash: th, nickname, city, tags, intro, wechat, avatar, photo, active: true, createdAt: now(), updatedAt: now() });
      }
      await save();
      const p = profileByToken(th);
      return send(res, 200, { profile: { ...publicCard(p, null), wechat: p.wechat, photo: p.photo || null } });
    }

    // 下架 / 删除
    if (req.method === 'POST' && pathname === '/api/profile/takedown') {
      if (!me) return send(res, 400, { error: '你还没有扩列卡' });
      me.active = false; me.updatedAt = now(); await save();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && pathname === '/api/profile') {
      if (!me) return send(res, 400, { error: '你还没有扩列卡' });
      state.profiles = state.profiles.filter(p => p.id !== me.id);
      state.likes = state.likes.filter(l => l.fromId !== me.id && l.targetId !== me.id);
      state.passes = state.passes.filter(l => l.fromId !== me.id && l.targetId !== me.id);
      state.blocks = state.blocks.filter(l => l.fromId !== me.id && l.targetId !== me.id);
      state.reports = state.reports.filter(l => l.fromId !== me.id && l.targetId !== me.id);
      await save();
      return send(res, 200, { ok: true });
    }

    // 只改小人形象（世界频道「改头像」用，不用重填整张卡）
    if (req.method === 'POST' && pathname === '/api/avatar') {
      if (!me) return send(res, 400, { error: '请先建自己的扩列卡再改头像' });
      if (!rateLimit('avatar:' + th, 30, 60 * 1000)) return send(res, 429, { error: '操作太频繁' });
      const b = await readBody(req);
      me.avatar = sanitizeAvatar(b.avatar, me.avatar);
      me.updatedAt = now();
      await save();
      return send(res, 200, { avatar: me.avatar });
    }

    // 缘分地球：所有上架用户按城市级粗略坐标标记（不含微信号，互选规则与发现页一致）
    if (req.method === 'GET' && pathname === '/api/globe') {
      let list = state.profiles.filter(p => p.active && reportCount(p.id) < 3 && CITY_COORDS[p.city]);
      if (me) list = list.filter(p => p.id === me.id || !isBlockedEither(me.id, p.id));
      const cards = list.slice(0, 300).map(p => ({ ...publicCard(p, me), mine: me ? p.id === me.id : false }));
      return send(res, 200, { cards });
    }

    // 发现页
    if (req.method === 'GET' && pathname === '/api/discover') {
      const city = url.searchParams.get('city') || '';
      const tag = url.searchParams.get('tag') || '';
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const random = url.searchParams.get('random') === '1';
      let list = state.profiles.filter(p => p.active && reportCount(p.id) < 3);
      if (me) list = list.filter(p => p.id !== me.id && !isBlockedEither(me.id, p.id)
        && !state.passes.some(x => x.fromId === me.id && x.targetId === p.id)
        && !hasLiked(me.id, p.id));
      if (city) list = list.filter(p => p.city === city);
      if (tag) list = list.filter(p => p.tags.includes(tag));
      if (q) list = list.filter(p => (p.nickname + p.intro + p.tags.join(' ')).toLowerCase().includes(q));
      // 兴趣契合度排序：共同标签多在前
      if (me && !random) list.sort((a, b) => b.tags.filter(t => me.tags.includes(t)).length - a.tags.filter(t => me.tags.includes(t)).length || b.createdAt - a.createdAt);
      if (random) list.sort(() => Math.random() - 0.5);
      return send(res, 200, { cards: list.slice(0, 50).map(p => publicCard(p, me)) });
    }

    // 想认识 / 跳过 / 拉黑 / 举报
    if (req.method === 'POST' && ['/api/like', '/api/pass', '/api/block', '/api/report'].includes(pathname)) {
      if (!me) return send(res, 400, { error: '请先建自己的扩列卡' });
      if (!rateLimit('act:' + th, 60, 60 * 1000)) return send(res, 429, { error: '操作太频繁' });
      const b = await readBody(req);
      const target = profileById(String(b.targetId || ''));
      if (!target || target.id === me.id) return send(res, 400, { error: '目标不存在' });
      if (pathname === '/api/like') {
        if (!hasLiked(me.id, target.id)) state.likes.push({ fromId: me.id, targetId: target.id, at: now() });
        await save();
        const mutual = isMutual(me.id, target.id);
        return send(res, 200, { matched: mutual, wechat: mutual ? target.wechat : null, card: publicCard(target, me) });
      }
      if (pathname === '/api/pass') {
        if (!state.passes.some(x => x.fromId === me.id && x.targetId === target.id)) state.passes.push({ fromId: me.id, targetId: target.id, at: now() });
        await save(); return send(res, 200, { ok: true });
      }
      if (pathname === '/api/block') {
        if (!state.blocks.some(x => x.fromId === me.id && x.targetId === target.id)) state.blocks.push({ fromId: me.id, targetId: target.id, at: now() });
        await save(); return send(res, 200, { ok: true });
      }
      // report
      if (!state.reports.some(x => x.fromId === me.id && x.targetId === target.id)) {
        state.reports.push({ fromId: me.id, targetId: target.id, reason: String(b.reason || '').slice(0, 100), at: now() });
      }
      let takenDown = false;
      if (reportCount(target.id) >= 3 && target.active) { target.active = false; takenDown = true; }
      await save();
      return send(res, 200, { ok: true, takenDown });
    }

    // 想认识你（单方面喜欢我、尚未互选）
    if (req.method === 'GET' && pathname === '/api/incoming') {
      if (!me) return send(res, 200, { cards: [] });
      const cards = state.likes.filter(l => l.targetId === me.id && !hasLiked(me.id, l.fromId))
        .map(l => profileById(l.fromId)).filter(p => p && p.active && !isBlockedEither(me.id, p.id))
        .map(p => publicCard(p, me));
      return send(res, 200, { cards });
    }

    // 已匹配
    if (req.method === 'GET' && pathname === '/api/matches') {
      if (!me) return send(res, 200, { cards: [] });
      const cards = state.likes.filter(l => l.fromId === me.id && hasLiked(l.targetId, me.id))
        .map(l => profileById(l.targetId)).filter(p => p && !isBlockedEither(me.id, p.id))
        .map(p => publicCard(p, me));
      return send(res, 200, { cards });
    }

    // 世界频道
    if (req.method === 'GET' && pathname === '/api/world') {
      const msgs = state.messages.filter(m => !m.deleted && new Set(state.msgReports.filter(r => r.msgId === m.id).map(r => r.fromId)).size < 3)
        .slice(-100).map(m => { const author = profileById(m.fromId); return { id: m.id, authorId: m.fromId, nickname: m.nickname, city: m.city, text: m.text, at: m.at, mine: me ? m.fromId === me.id : false, avatar: sanitizeAvatar(author && author.avatar), tags: author ? (author.tags || []).slice(0, 2) : [], hasPhoto: !!(author && author.photo) }; });
      return send(res, 200, { messages: msgs });
    }
    if (req.method === 'POST' && pathname === '/api/world') {
      if (!me) return send(res, 400, { error: '请先建自己的扩列卡再发言' });
      const b = await readBody(req);
      const text = String(b.text || '').trim();
      if (!text || text.length > 200) return send(res, 400, { error: '评论需为 1-200 字' });
      const bad = checkText(text, { world: true });
      if (bad) return send(res, 400, { error: '发布失败：' + bad + '。世界频道禁止脏话、手机号、网址、微信号和广告。' });
      if (!rateLimit('world:' + th, 5, 60 * 1000)) return send(res, 429, { error: '发言太频繁，每分钟最多 5 条' });
      const msg = { id: uid(), fromId: me.id, nickname: me.nickname, city: me.city, text, at: now(), deleted: false };
      state.messages.push(msg);
      if (state.messages.length > 2000) state.messages = state.messages.slice(-2000);
      await save();
      return send(res, 200, { message: { id: msg.id, nickname: msg.nickname, city: msg.city, text: msg.text, at: msg.at, mine: true } });
    }
    if (req.method === 'POST' && pathname === '/api/world/report') {
      if (!me) return send(res, 400, { error: '请先建自己的扩列卡' });
      const b = await readBody(req);
      const msg = state.messages.find(m => m.id === String(b.msgId || ''));
      if (!msg) return send(res, 400, { error: '评论不存在' });
      if (!state.msgReports.some(r => r.fromId === me.id && r.msgId === msg.id)) state.msgReports.push({ fromId: me.id, msgId: msg.id, at: now() });
      await save();
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 400, { error: e.message || '请求错误' });
  }
}

initStorage().then(() => {
  http.createServer(handler).listen(PORT, '0.0.0.0', () => console.log(`扩列圈已启动: http://0.0.0.0:${PORT}`));
}).catch(e => { console.error('启动失败', e); process.exit(1); });
