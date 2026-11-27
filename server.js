const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const PLAYER_COLORS = ['#f0821e', '#38bdf8', '#4ade80', '#c084fc'];
const MAX_SPEED_PX_S = 610;

const DATA_DIR = path.join(__dirname, 'data');
const LEADERBOARD_FILE = path.join(DATA_DIR, 'leaderboard.json');
const SHOP_PURCHASES_FILE = path.join(DATA_DIR, 'shop_purchases.json');
const SHOP_SECRET_FILE = path.join(DATA_DIR, 'shop_secret.key');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias, renovável a cada uso

// ---------------- Itens Limitados Oficialmente Controlados pelo Servidor ----------------
const LIMITED_SHOP_ITEMS = {
  xmas_2026: {
    id: 'xmas_2026',
    category: 'skin',
    name: 'Trenó da Obra',
    price: 5000,
    // Disponível na loja somente até 31/12/2026 às 23h59min59s (Horário de Brasília, UTC-3)
    limitedUntil: new Date('2026-12-31T23:59:59.999-03:00').getTime(),
  },
};

function getServerNow() {
  if (process.env.DEBUG_SHOP_NOW) {
    const t = new Date(process.env.DEBUG_SHOP_NOW).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return Date.now();
}

function loadOrCreateShopSecret() {
  if (process.env.SHOP_SECRET && process.env.SHOP_SECRET.trim().length >= 16) {
    return process.env.SHOP_SECRET.trim();
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(SHOP_SECRET_FILE)) {
      const existing = fs.readFileSync(SHOP_SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SHOP_SECRET_FILE, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch (err) {
    console.error('Aviso ao inicializar chave da loja:', err.message);
    return 'arafer-fallback-secret-' + __dirname;
  }
}

const SHOP_SECRET = loadOrCreateShopSecret();

// ---------------- Registro Persistente de Compras Limitadas ----------------
function createEmptyPurchasesStore() {
  return {
    version: 1,
    updatedAt: Date.now(),
    players: {}, // chave (username da conta ou playerId legado) -> { [itemId]: { itemId, playerName, price, purchasedAt, receipt } }
  };
}

let shopPurchases = createEmptyPurchasesStore();

function loadShopPurchases() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(SHOP_PURCHASES_FILE)) {
      shopPurchases = createEmptyPurchasesStore();
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(SHOP_PURCHASES_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.players && typeof parsed.players === 'object') {
      shopPurchases = {
        version: 1,
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        players: parsed.players,
      };
    }
  } catch (err) {
    console.error('Erro ao carregar compras da loja:', err.message);
    shopPurchases = createEmptyPurchasesStore();
  }
}

function saveShopPurchases() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = SHOP_PURCHASES_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(shopPurchases, null, 2), 'utf8');
    fs.renameSync(tmpFile, SHOP_PURCHASES_FILE);
  } catch (err) {
    console.error('Erro ao salvar compras da loja:', err.message);
  }
}

loadShopPurchases();

function sanitizePlayerId(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned.length >= 8 ? cleaned : '';
}

function signLimitedReceipt(key, itemId, purchasedAt) {
  const payload = `${key}|${itemId}|${purchasedAt}`;
  const sig = crypto.createHmac('sha256', SHOP_SECRET).update(payload).digest('hex');
  return `${payload}|${sig}`;
}

function verifyLimitedReceipt(receipt, expectedKey, expectedItemId) {
  if (typeof receipt !== 'string' || !expectedKey || !expectedItemId) return null;
  const parts = receipt.split('|');
  if (parts.length !== 4) return null;
  const [key, itemId, purchasedAtStr, sig] = parts;
  if (key !== expectedKey || itemId !== expectedItemId) return null;

  const item = LIMITED_SHOP_ITEMS[itemId];
  if (!item) return null;

  const purchasedAt = Number(purchasedAtStr);
  if (!Number.isFinite(purchasedAt) || purchasedAt <= 0 || purchasedAt > item.limitedUntil) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', SHOP_SECRET)
    .update(`${key}|${itemId}|${purchasedAt}`)
    .digest('hex');

  try {
    const a = Buffer.from(sig, 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { key, itemId, purchasedAt, receipt };
  } catch {
    return null;
  }
}

// Identidade do jogador: conta (username, via token) tem prioridade; playerId é legado/migração
function resolveIdentity(body) {
  const username = body && body.token ? resolveSession(body.token) : null;
  const playerId = body ? sanitizePlayerId(body.playerId) : '';
  return { username, playerId };
}

function preferredKey(identity) {
  return (identity && (identity.username || identity.playerId)) || '';
}

function getStoredOrVerifiedReceipt(identity, itemId, rawReceipts) {
  const item = LIMITED_SHOP_ITEMS[itemId];
  const prefKey = preferredKey(identity);
  if (!item || !prefKey) return null;
  const otherKey = (identity.username && identity.playerId && identity.playerId !== identity.username)
    ? identity.playerId
    : null;

  // 1. Registro salvo no servidor sob a chave preferida (username da conta)
  let rec = shopPurchases.players[prefKey] && shopPurchases.players[prefKey][itemId];
  if (rec && Number(rec.purchasedAt) <= item.limitedUntil) {
    const valid = verifyLimitedReceipt(rec.receipt, prefKey, itemId);
    if (valid) return valid.receipt;
    const resigned = signLimitedReceipt(prefKey, itemId, Number(rec.purchasedAt));
    rec.receipt = resigned;
    saveShopPurchases();
    return resigned;
  }

  // 2. Migração: compra registrada sob o ID antigo (navegador) -> move para a conta
  if (otherKey) {
    const oldRec = shopPurchases.players[otherKey] && shopPurchases.players[otherKey][itemId];
    if (oldRec && Number(oldRec.purchasedAt) <= item.limitedUntil) {
      const newReceipt = signLimitedReceipt(prefKey, itemId, Number(oldRec.purchasedAt));
      if (!shopPurchases.players[prefKey]) shopPurchases.players[prefKey] = {};
      shopPurchases.players[prefKey][itemId] = {
        itemId,
        playerName: oldRec.playerName || identity.username || 'Operador',
        price: item.price,
        purchasedAt: Number(oldRec.purchasedAt),
        receipt: newReceipt,
      };
      shopPurchases.updatedAt = Date.now();
      saveShopPurchases();
      return newReceipt;
    }
  }

  // 3. Recibo criptográfico HMAC enviado pelo cliente (chave preferida ou antiga)
  const candidate = rawReceipts && typeof rawReceipts === 'object' ? rawReceipts[itemId] : null;
  if (candidate) {
    let verified = verifyLimitedReceipt(candidate, prefKey, itemId);
    let sourceKey = prefKey;
    if (!verified && otherKey) {
      verified = verifyLimitedReceipt(candidate, otherKey, itemId);
      sourceKey = otherKey;
    }
    if (verified) {
      const finalReceipt = sourceKey === prefKey
        ? verified.receipt
        : signLimitedReceipt(prefKey, itemId, verified.purchasedAt);
      if (!shopPurchases.players[prefKey]) shopPurchases.players[prefKey] = {};
      shopPurchases.players[prefKey][itemId] = {
        itemId,
        playerName: identity.username || 'Operador',
        price: item.price,
        purchasedAt: verified.purchasedAt,
        receipt: finalReceipt,
      };
      shopPurchases.updatedAt = Date.now();
      saveShopPurchases();
      return finalReceipt;
    }
  }

  return null;
}

function getVerifiedLimitedSet(identity, rawReceipts) {
  const set = new Set();
  if (!preferredKey(identity)) return set;
  for (const itemId of Object.keys(LIMITED_SHOP_ITEMS)) {
    if (getStoredOrVerifiedReceipt(identity, itemId, rawReceipts)) {
      set.add(itemId);
    }
  }
  return set;
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload muito grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

// ---------------- Contas de Jogadores (nomes únicos) ----------------
function createEmptyAccounts() {
  return { version: 1, updatedAt: Date.now(), users: {} };
}

let accounts = createEmptyAccounts();

function loadAccounts() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(ACCOUNTS_FILE)) {
      accounts = createEmptyAccounts();
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
      accounts = {
        version: 1,
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        users: parsed.users,
      };
    }
  } catch (err) {
    console.error('Erro ao carregar contas:', err.message);
    accounts = createEmptyAccounts();
  }
}

function saveAccounts() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = ACCOUNTS_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(accounts, null, 2), 'utf8');
    fs.renameSync(tmpFile, ACCOUNTS_FILE);
  } catch (err) {
    console.error('Erro ao salvar contas:', err.message);
  }
}

loadAccounts();

// Nome de usuário: 3 a 16 caracteres, apenas letras, números e _ (sem espaços).
// A unicidade é verificada sem diferenciar maiúsculas/minúsculas.
function sanitizeUsername(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  // Recusa (não "limpa") nomes com espaços, acentos ou símbolos: o jogador vê o erro e corrige
  return /^[A-Za-z0-9_]{3,16}$/.test(trimmed) ? trimmed : '';
}

function usernameKey(username) {
  return (username || '').toLowerCase();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, parts[1], 64);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function emptyProgress() {
  return {
    coins: 0,
    ownedImpl: {},
    levels: {},
    equippedId: null,
    customOwned: {},
    customEquipped: { paint: 'default', wheel: 'default', skin: 'none' },
    hi: 0,
  };
}

// Valida e normaliza o progresso enviado pelo cliente (evita dados corrompidos)
function sanitizeProgress(raw) {
  const p = (raw && typeof raw === 'object') ? raw : {};
  const cleanId = (v) => (typeof v === 'string' ? v.replace(/[^a-z0-9_]/gi, '').slice(0, 24) : '');

  const cleanBoolMap = (obj) => {
    const out = {};
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) {
        const key = cleanId(k);
        if (key && v === true) out[key] = true;
      }
    }
    return out;
  };

  const cleanLevelMap = (obj) => {
    const out = {};
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) {
        const key = cleanId(k);
        const lvl = Math.floor(Number(v));
        if (key && Number.isFinite(lvl)) out[key] = Math.max(1, Math.min(99, lvl));
      }
    }
    return out;
  };

  const cleanCustomMap = (obj) => {
    const out = {};
    if (obj && typeof obj === 'object') {
      for (const [cat, val] of Object.entries(obj)) {
        const c = (typeof cat === 'string' ? cat.replace(/[^a-z]/gi, '').slice(0, 12) : '');
        if (!c || !val || typeof val !== 'object') continue;
        const inner = {};
        for (const [k, v] of Object.entries(val)) {
          const key = cleanId(k);
          if (key && v === true) inner[key] = true;
        }
        out[c] = inner;
      }
    }
    return out;
  };

  const customEquipped = { paint: 'default', wheel: 'default', skin: 'none' };
  if (p.customEquipped && typeof p.customEquipped === 'object') {
    for (const cat of ['paint', 'wheel', 'skin']) {
      const v = p.customEquipped[cat];
      const cleaned = cleanId(v);
      if (cleaned) customEquipped[cat] = cleaned;
    }
  }

  const equipped = cleanId(p.equippedId);

  return {
    coins: Math.max(0, Math.min(999999999, Math.floor(Number(p.coins) || 0))),
    ownedImpl: cleanBoolMap(p.ownedImpl),
    levels: cleanLevelMap(p.levels),
    equippedId: equipped || null,
    customOwned: cleanCustomMap(p.customOwned),
    customEquipped,
    hi: Math.max(0, Math.min(999999999, Math.floor(Number(p.hi) || 0))),
  };
}

// ---------------- Sessões de Login ----------------
function createEmptySessions() {
  return { version: 1, sessions: {} };
}

let sessions = createEmptySessions();

function loadSessions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(SESSIONS_FILE)) {
      sessions = createEmptySessions();
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      sessions = { version: 1, sessions: parsed.sessions };
    }
    const now = Date.now();
    let changed = false;
    for (const [token, s] of Object.entries(sessions.sessions)) {
      if (!s || !s.username || Number(s.expiresAt) <= now) {
        delete sessions.sessions[token];
        changed = true;
      }
    }
    if (changed) saveSessions();
  } catch (err) {
    console.error('Erro ao carregar sessões:', err.message);
    sessions = createEmptySessions();
  }
}

function saveSessions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = SESSIONS_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(sessions, null, 2), 'utf8');
    fs.renameSync(tmpFile, SESSIONS_FILE);
  } catch (err) {
    console.error('Erro ao salvar sessões:', err.message);
  }
}

loadSessions();

function createSession(usernameLower) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.sessions[token] = {
    username: usernameLower,
    expiresAt: Date.now() + SESSION_TTL_MS,
    renewedAt: Date.now(),
  };
  saveSessions();
  return token;
}

// Retorna o nome de exibição da conta ou null. Renova o prazo a cada uso (deslizante).
function resolveSession(token) {
  if (typeof token !== 'string' || !token) return null;
  const s = sessions.sessions[token];
  if (!s) return null;
  const now = Date.now();
  if (Number(s.expiresAt) <= now) {
    delete sessions.sessions[token];
    saveSessions();
    return null;
  }
  const user = accounts.users[s.username];
  if (!user) return null;
  s.expiresAt = now + SESSION_TTL_MS;
  if (!s.renewedAt || now - Number(s.renewedAt) > 12 * 60 * 60 * 1000) {
    s.renewedAt = now;
    saveSessions();
  }
  return user.username;
}

function destroySession(token) {
  if (typeof token === 'string' && sessions.sessions[token]) {
    delete sessions.sessions[token];
    saveSessions();
  }
}

// ---------------- Proteção básica contra força bruta no login ----------------
const authFailures = new Map(); // ip -> { count, firstAt, lockedUntil }

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) ? req.socket.remoteAddress : 'unknown';
}

function isAuthRateLimited(ip) {
  const rec = authFailures.get(ip);
  if (!rec) return false;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) return true;
  if (rec.lockedUntil && Date.now() >= rec.lockedUntil) authFailures.delete(ip);
  return false;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  let rec = authFailures.get(ip);
  if (!rec || now - rec.firstAt > 10 * 60 * 1000) {
    rec = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  rec.count += 1;
  if (rec.count >= 10) rec.lockedUntil = now + 60 * 1000;
  authFailures.set(ip, rec);
}

function clearAuthFailures(ip) {
  authFailures.delete(ip);
}

// ---------------- Global Leaderboard Store ----------------
function createEmptyLeaderboard() {
  return {
    version: 1,
    totalRaces: 0,
    updatedAt: Date.now(),
    players: {},
  };
}

let leaderboard = createEmptyLeaderboard();

function loadLeaderboard() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(LEADERBOARD_FILE)) {
      leaderboard = createEmptyLeaderboard();
      return;
    }
    const raw = fs.readFileSync(LEADERBOARD_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.players && typeof parsed.players === 'object') {
      leaderboard = {
        version: 1,
        totalRaces: Math.max(0, Number(parsed.totalRaces) || 0),
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        players: parsed.players,
      };
    }
  } catch (err) {
    console.error('Erro ao carregar leaderboard global:', err.message);
    leaderboard = createEmptyLeaderboard();
  }
}

function saveLeaderboard() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = LEADERBOARD_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(leaderboard, null, 2), 'utf8');
    fs.renameSync(tmpFile, LEADERBOARD_FILE);
  } catch (err) {
    console.error('Erro ao salvar leaderboard global:', err.message);
  }
}

loadLeaderboard();

function sanitizeName(raw, fallback = 'Operador') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return cleaned || fallback;
}

function normalizePlayerKey(name) {
  return sanitizeName(name, '').toLowerCase();
}

function sanitizeImpl(raw) {
  if (raw === 'pa' || raw === 'martelo') return raw;
  return null;
}

function sanitizeColor(raw) {
  return PLAYER_COLORS.includes(raw) ? raw : PLAYER_COLORS[0];
}

function sanitizeCustom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clean = (v) => (typeof v === 'string' ? v.replace(/[^a-z0-9_]/gi, '').slice(0, 20) : '');
  const paint = clean(raw.paint) || 'default';
  const wheel = clean(raw.wheel) || 'default';
  const skin = clean(raw.skin) || 'none';
  return { paint, wheel, skin };
}

// Valida skins limitadas enviadas pelo jogador no Multiplayer / Leaderboard
function validatePlayerCustom(rawCustom, verifiedLimitedSet) {
  const safe = sanitizeCustom(rawCustom);
  if (!safe) return null;
  if (LIMITED_SHOP_ITEMS[safe.skin]) {
    if (!verifiedLimitedSet || !verifiedLimitedSet.has(safe.skin)) {
      safe.skin = 'none';
    }
  }
  return safe;
}

function compareByDistance(a, b) {
  if (b.bestDistance !== a.bestDistance) return b.bestDistance - a.bestDistance;
  if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
  if (b.wins !== a.wins) return b.wins - a.wins;
  return (a.updatedAt || 0) - (b.updatedAt || 0);
}

function compareByScore(a, b) {
  if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
  if (b.bestDistance !== a.bestDistance) return b.bestDistance - a.bestDistance;
  if (b.wins !== a.wins) return b.wins - a.wins;
  return (a.updatedAt || 0) - (b.updatedAt || 0);
}

function compareByWins(a, b) {
  if (b.wins !== a.wins) return b.wins - a.wins;
  const rateA = a.races > 0 ? a.wins / a.races : 0;
  const rateB = b.races > 0 ? b.wins / b.races : 0;
  if (rateB !== rateA) return rateB - rateA;
  if (b.bestDistance !== a.bestDistance) return b.bestDistance - a.bestDistance;
  return (a.updatedAt || 0) - (b.updatedAt || 0);
}

function buildRankedEntries() {
  const all = Object.values(leaderboard.players).map((p) => ({
    key: p.key,
    name: p.name,
    color: sanitizeColor(p.color),
    bestDistance: Math.max(0, Math.floor(Number(p.bestDistance) || 0)),
    bestScore: Math.max(0, Math.floor(Number(p.bestScore) || 0)),
    wins: Math.max(0, Math.floor(Number(p.wins) || 0)),
    races: Math.max(0, Math.floor(Number(p.races) || 0)),
    totalDistance: Math.max(0, Math.floor(Number(p.totalDistance) || 0)),
    bestImpl: sanitizeImpl(p.bestImpl),
    lastImpl: sanitizeImpl(p.lastImpl),
    custom: sanitizeCustom(p.custom),
    updatedAt: Number(p.updatedAt) || 0,
    rankDist: 0,
    rankScore: 0,
    rankWins: 0,
  }));

  const byDist = [...all].sort(compareByDistance);
  byDist.forEach((item, idx) => { item.rankDist = idx + 1; });

  const byScore = [...all].sort(compareByScore);
  byScore.forEach((item, idx) => { item.rankScore = idx + 1; });

  const byWins = [...all].sort(compareByWins);
  byWins.forEach((item, idx) => { item.rankWins = idx + 1; });

  return { all, byDist, byScore, byWins };
}

function getLeaderboardPayload(sort = 'distance', playerName = '', limit = 100) {
  const safeSort = (sort === 'score' || sort === 'wins') ? sort : 'distance';
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 100));
  const { all, byDist, byScore, byWins } = buildRankedEntries();

  const sorted = safeSort === 'score' ? byScore : safeSort === 'wins' ? byWins : byDist;
  const entries = sorted.slice(0, safeLimit);

  const playerKey = normalizePlayerKey(playerName);
  const me = playerKey ? (all.find((e) => e.key === playerKey) || null) : null;

  return {
    ok: true,
    sort: safeSort,
    totalRaces: leaderboard.totalRaces,
    totalPlayers: all.length,
    updatedAt: leaderboard.updatedAt,
    topLeader: byDist[0] || null,
    me,
    entries,
  };
}

function recordRaceToLeaderboard(room, ranking) {
  const validRuns = ranking.filter((r) => r.distance > 0 || r.score > 0);
  if (validRuns.length === 0) return {};

  const now = Date.now();
  const isCompetitive = (room.startPlayerCount || ranking.length) >= 2;
  const topDistance = validRuns[0] ? validRuns[0].distance : 0;
  const topScore = validRuns[0] ? validRuns[0].score : 0;

  leaderboard.totalRaces += 1;
  leaderboard.updatedAt = now;

  const personalFlags = new Map();

  for (let i = 0; i < validRuns.length; i++) {
    const r = validRuns[i];
    const key = normalizePlayerKey(r.name);
    if (!key) continue;

    let entry = leaderboard.players[key];
    const isWinner = isCompetitive && r.distance > 0 && r.distance === topDistance && r.score === topScore;
    let isNewDistRecord = false;
    let isNewScoreRecord = false;

    if (!entry) {
      entry = {
        key,
        name: sanitizeName(r.name),
        color: sanitizeColor(r.color),
        bestDistance: r.distance,
        bestScore: r.score,
        wins: isWinner ? 1 : 0,
        races: 1,
        totalDistance: r.distance,
        bestImpl: sanitizeImpl(r.impl),
        lastImpl: sanitizeImpl(r.impl),
        custom: sanitizeCustom(r.custom),
        updatedAt: now,
      };
      isNewDistRecord = r.distance > 0;
      isNewScoreRecord = r.score > 0;
      leaderboard.players[key] = entry;
    } else {
      entry.name = sanitizeName(r.name);
      entry.color = sanitizeColor(r.color);
      entry.races = (Number(entry.races) || 0) + 1;
      entry.totalDistance = (Number(entry.totalDistance) || 0) + r.distance;
      entry.lastImpl = sanitizeImpl(r.impl);
      if (r.custom) entry.custom = sanitizeCustom(r.custom);
      entry.updatedAt = now;

      if (r.distance > (Number(entry.bestDistance) || 0)) {
        entry.bestDistance = r.distance;
        entry.bestImpl = sanitizeImpl(r.impl);
        isNewDistRecord = true;
      }
      if (r.score > (Number(entry.bestScore) || 0)) {
        entry.bestScore = r.score;
        isNewScoreRecord = true;
      }
      if (isWinner) {
        entry.wins = (Number(entry.wins) || 0) + 1;
      }
    }

    personalFlags.set(r.id, { key, isNewDistRecord, isNewScoreRecord, isWinner });
  }

  saveLeaderboard();

  const { all } = buildRankedEntries();
  const byKey = new Map(all.map((e) => [e.key, e]));
  const updates = {};
  for (const [id, flags] of personalFlags.entries()) {
    const ranked = byKey.get(flags.key);
    if (ranked) {
      updates[id] = {
        distRank: ranked.rankDist,
        scoreRank: ranked.rankScore,
        winsRank: ranked.rankWins,
        bestDistance: ranked.bestDistance,
        bestScore: ranked.bestScore,
        wins: ranked.wins,
        races: ranked.races,
        isNewDistRecord: flags.isNewDistRecord,
        isNewScoreRecord: flags.isNewScoreRecord,
        isWinner: flags.isWinner,
      };
    }
  }
  return updates;
}

// ---------------- HTTP Server ----------------
const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const pathname = parsed.pathname;

  if (pathname === '/' || pathname === '/index.html') {
    const publicIndex = path.join(__dirname, 'public', 'index.html');
    const rootIndex = path.join(__dirname, 'index.html');
    const filePath = fs.existsSync(publicIndex) ? publicIndex : rootIndex;
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Erro ao carregar o jogo.');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
    return;
  }

  // ---------------- Contas: registro, login, sessão e progresso ----------------
  if (req.method === 'POST' && pathname === '/api/auth/register') {
    try {
      const body = await readJsonBody(req);
      const ip = clientIp(req);
      if (isAuthRateLimited(ip)) {
        sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde um minuto e tente de novo.' });
        return;
      }
      const username = sanitizeUsername(body.username);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!username) {
        sendJson(res, 400, { ok: false, error: 'Nome de usuário inválido. Use de 3 a 16 letras, números ou _ (sem espaços nem acentos).' });
        return;
      }
      if (password.length < 6 || password.length > 64) {
        sendJson(res, 400, { ok: false, error: 'A senha deve ter entre 6 e 64 caracteres.' });
        return;
      }
      const key = usernameKey(username);
      if (accounts.users[key]) {
        sendJson(res, 409, { ok: false, error: 'Este nome de usuário já está em uso. Escolha outro nome.' });
        return;
      }
      const now = Date.now();
      // Migração: jogador que já tinha progresso local envia o progresso atual junto
      const initialProgress = body.progress ? sanitizeProgress(body.progress) : emptyProgress();
      accounts.users[key] = {
        username,
        passwordHash: hashPassword(password),
        createdAt: now,
        lastLoginAt: now,
        progress: initialProgress,
      };
      accounts.updatedAt = now;
      saveAccounts();
      clearAuthFailures(ip);
      const token = createSession(key);
      sendJson(res, 201, { ok: true, token, username, progress: accounts.users[key].progress });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Erro ao criar conta.' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await readJsonBody(req);
      const ip = clientIp(req);
      if (isAuthRateLimited(ip)) {
        sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde um minuto e tente de novo.' });
        return;
      }
      const username = sanitizeUsername(body.username);
      const password = typeof body.password === 'string' ? body.password : '';
      const key = usernameKey(username);
      const user = key ? accounts.users[key] : null;
      if (!user || !verifyPassword(password, user.passwordHash)) {
        recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: 'Nome de usuário ou senha incorretos.' });
        return;
      }
      user.lastLoginAt = Date.now();
      accounts.updatedAt = Date.now();
      saveAccounts();
      clearAuthFailures(ip);
      const token = createSession(key);
      sendJson(res, 200, { ok: true, token, username: user.username, progress: user.progress });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Erro ao entrar.' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    try {
      const body = await readJsonBody(req);
      destroySession(body.token);
    } catch { /* ignora */ }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/auth/me') {
    try {
      const body = await readJsonBody(req);
      const username = resolveSession(body.token);
      if (!username) {
        sendJson(res, 401, { ok: false, error: 'Sessão expirada. Faça login novamente.' });
        return;
      }
      const user = accounts.users[usernameKey(username)];
      sendJson(res, 200, { ok: true, username: user.username, progress: user.progress });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Erro.' });
    }
    return;
  }

  // Salva o progresso do jogador logado no servidor (acompanha em qualquer navegador)
  if (req.method === 'POST' && pathname === '/api/progress') {
    try {
      const body = await readJsonBody(req);
      const username = resolveSession(body.token);
      if (!username) {
        sendJson(res, 401, { ok: false, error: 'Sessão expirada.' });
        return;
      }
      const user = accounts.users[usernameKey(username)];
      user.progress = sanitizeProgress(body.progress);
      accounts.updatedAt = Date.now();
      saveAccounts();
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Erro ao salvar progresso.' });
    }
    return;
  }

  // Hora oficial do servidor para impedir adulteração de relógio local
  if (req.method === 'GET' && pathname === '/api/shop-time') {
    const now = getServerNow();
    const deadlines = {};
    for (const [id, cfg] of Object.entries(LIMITED_SHOP_ITEMS)) {
      deadlines[id] = cfg.limitedUntil;
    }
    sendJson(res, 200, { ok: true, serverNow: now, deadlines });
    return;
  }

  // Sincroniza relógio oficial + verifica recibos das skins limitadas do jogador
  if (req.method === 'POST' && pathname === '/api/shop/sync') {
    try {
      const body = await readJsonBody(req);
      const now = getServerNow();
      const identity = resolveIdentity(body);
      const receipts = body.receipts && typeof body.receipts === 'object' ? body.receipts : {};
      const items = {};

      for (const [id, cfg] of Object.entries(LIMITED_SHOP_ITEMS)) {
        const validReceipt = getStoredOrVerifiedReceipt(identity, id, receipts);
        items[id] = {
          id,
          price: cfg.price,
          limitedUntil: cfg.limitedUntil,
          saleOpen: now <= cfg.limitedUntil,
          owned: !!validReceipt,
          receipt: validReceipt || null,
        };
      }

      sendJson(res, 200, { ok: true, serverNow: now, items });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Requisição inválida.' });
    }
    return;
  }

  // Valida a compra de skin limitada no servidor (checa prazo oficial, valor e assina recibo HMAC)
  if (req.method === 'POST' && pathname === '/api/shop/buy-limited') {
    try {
      const body = await readJsonBody(req);
      const now = getServerNow();
      const identity = resolveIdentity(body);
      const key = preferredKey(identity);
      const playerName = identity.username || sanitizeName(body.playerName, 'Operador');
      const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
      const clientCoins = Math.floor(Number(body.clientCoins) || 0);
      const item = LIMITED_SHOP_ITEMS[itemId];

      if (!key || !item) {
        sendJson(res, 400, { ok: false, code: 'INVALID_REQUEST', serverNow: now, error: 'Dados de compra inválidos.' });
        return;
      }

      // Se o jogador já comprou anteriormente dentro do prazo, devolve o recibo sem cobrar novamente
      const existingReceipt = getStoredOrVerifiedReceipt(identity, itemId, body.receipts);
      if (existingReceipt) {
        sendJson(res, 200, {
          ok: true,
          alreadyOwned: true,
          itemId,
          price: item.price,
          receipt: existingReceipt,
          serverNow: now,
        });
        return;
      }

      // Checa o prazo pelo relógio oficial do SERVIDOR (impossível burlar mudando a data do PC/celular)
      if (now > item.limitedUntil) {
        sendJson(res, 403, {
          ok: false,
          code: 'EXPIRED',
          serverNow: now,
          error: 'Prazo encerrado em 31/12/2026 às 23h59! Esta skin especial não está mais na loja.',
        });
        return;
      }

      // Checa se possui as moedas necessárias (5.000 moedas)
      if (clientCoins < item.price) {
        sendJson(res, 400, {
          ok: false,
          code: 'INSUFFICIENT_COINS',
          serverNow: now,
          error: `Moedas insuficientes. São necessárias ${item.price.toLocaleString('pt-BR')} moedas.`,
        });
        return;
      }

      // Emite recibo criptográfico permanente e grava no servidor (chave = conta, se logado)
      const receipt = signLimitedReceipt(key, itemId, now);
      if (!shopPurchases.players[key]) shopPurchases.players[key] = {};
      shopPurchases.players[key][itemId] = {
        itemId,
        playerName,
        price: item.price,
        purchasedAt: now,
        receipt,
      };
      shopPurchases.updatedAt = now;
      saveShopPurchases();

      sendJson(res, 200, {
        ok: true,
        alreadyOwned: false,
        itemId,
        price: item.price,
        purchasedAt: now,
        receipt,
        serverNow: now,
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || 'Erro ao processar compra.' });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/leaderboard') {
    const sort = parsed.searchParams.get('sort') || 'distance';
    const player = parsed.searchParams.get('player') || '';
    const limit = parsed.searchParams.get('limit') || '100';
    const payload = getLeaderboardPayload(sort, player, limit);
    sendJson(res, 200, payload);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

// rooms: Map<code, { code, status: 'lobby'|'playing'|'finished', seed, startedAt, startPlayerCount, raceRecorded, players, participants }>
const rooms = new Map();

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? genRoomCode() : code;
}

function serializePlayers(room) {
  return Array.from(room.players.values()).map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    ready: p.ready,
    isHost: p.isHost,
    alive: p.alive,
    distance: p.distance,
    score: p.score || 0,
    y: p.y,
    duck: p.duck,
    impl: p.impl,
    custom: p.custom || null,
  }));
}

function broadcast(room, msg, excludeId = null) {
  const raw = JSON.stringify(msg);
  for (const p of room.players.values()) {
    if (p.id !== excludeId && p.ws.readyState === 1) {
      p.ws.send(raw);
    }
  }
}

function clampRunMetrics(room, rawDistance, rawScore) {
  const elapsed = Math.max(0.5, (Date.now() - (room.startedAt || Date.now())) / 1000);
  const maxDist = Math.floor(MAX_SPEED_PX_S * (elapsed + 2.5));
  const maxScore = Math.floor(170 * (elapsed + 3));
  const distance = Math.max(0, Math.min(maxDist, Math.floor(Number(rawDistance) || 0)));
  const score = Math.max(0, Math.min(maxScore, Math.floor(Number(rawScore) || 0)));
  return { distance, score };
}

function buildRoomRanking(room) {
  const source = room.participants && room.participants.size > 0
    ? Array.from(room.participants.values())
    : Array.from(room.players.values());

  return source
    .map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      distance: Math.floor(Number(p.distance) || 0),
      score: Math.floor(Number(p.score) || 0),
      impl: sanitizeImpl(p.impl),
      custom: p.custom || null,
      disconnected: !!p.disconnected,
    }))
    .sort((a, b) => {
      if (b.distance !== a.distance) return b.distance - a.distance;
      return b.score - a.score;
    });
}

function checkRaceOver(room) {
  if (room.status !== 'playing') return;
  const players = Array.from(room.players.values());
  if (players.length === 0) return;
  const anyAlive = players.some((p) => p.alive);
  if (!anyAlive) {
    room.status = 'finished';
    const ranking = buildRoomRanking(room);
    let leaderboardUpdates = {};
    if (!room.raceRecorded) {
      room.raceRecorded = true;
      leaderboardUpdates = recordRaceToLeaderboard(room, ranking);
    }
    const enrichedRanking = ranking.map((r) => {
      const u = leaderboardUpdates[r.id];
      return u ? { ...r, ...u } : r;
    });
    broadcast(room, {
      type: 'race_over',
      ranking: enrichedRanking,
      leaderboardUpdates,
      totalRaces: leaderboard.totalRaces,
    });
  }
}

// Garante UM jogador por nome único: a mesma conta não pode estar em duas salas
function findRoomWithUsername(username, ownClientId) {
  const target = usernameKey(username);
  if (!target) return null;
  for (const room of rooms.values()) {
    for (const p of room.players.values()) {
      if (p.id !== ownClientId && usernameKey(p.username) === target) return room;
    }
  }
  return null;
}

let nextClientId = 1;

wss.on('connection', (ws) => {
  const clientId = 'p' + nextClientId++;
  let currentRoom = null;

  ws.send(JSON.stringify({ type: 'welcome', id: clientId }));

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (data.type === 'get_leaderboard') {
      const payload = getLeaderboardPayload(data.sort, data.playerName, data.limit);
      ws.send(JSON.stringify({ type: 'leaderboard_data', ...payload }));
      return;
    }

    if (data.type === 'create_room') {
      // Multiplayer exige conta logada: o nome é o nome único da conta (verificado pelo token)
      const identity = resolveIdentity(data);
      if (!identity.username) {
        ws.send(JSON.stringify({ type: 'error', message: 'Faça login para criar sala no multiplayer.' }));
        return;
      }
      const busyRoom = findRoomWithUsername(identity.username, clientId);
      if (busyRoom) {
        ws.send(JSON.stringify({ type: 'error', message: 'Esta conta já está em uma sala (código ' + busyRoom.code + '). Feche a outra janela ou aparelho.' }));
        return;
      }
      if (currentRoom) leaveCurrentRoom();
      const code = genRoomCode();
      const room = {
        code,
        status: 'lobby',
        seed: 0,
        startedAt: 0,
        startPlayerCount: 0,
        raceRecorded: false,
        players: new Map(),
        participants: new Map(),
      };
      const verifiedLimited = getVerifiedLimitedSet(identity, data.receipts);
      const player = {
        id: clientId,
        ws,
        username: identity.username,
        playerId: identity.playerId,
        verifiedLimited,
        name: identity.username,
        color: PLAYER_COLORS[0],
        ready: true,
        isHost: true,
        alive: true,
        distance: 0,
        score: 0,
        y: 0,
        duck: false,
        impl: sanitizeImpl(data.impl),
        custom: validatePlayerCustom(data.custom, verifiedLimited),
      };
      room.players.set(clientId, player);
      rooms.set(code, room);
      currentRoom = room;
      ws.send(JSON.stringify({
        type: 'room_joined',
        code,
        selfId: clientId,
        players: serializePlayers(room),
      }));
    }

    else if (data.type === 'join_room') {
      // Multiplayer exige conta logada: o nome é o nome único da conta (verificado pelo token)
      const identity = resolveIdentity(data);
      if (!identity.username) {
        ws.send(JSON.stringify({ type: 'error', message: 'Faça login para entrar no multiplayer.' }));
        return;
      }
      const code = (data.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        ws.send(JSON.stringify({ type: 'error', message: 'Sala não encontrada.' }));
        return;
      }
      if (room.status !== 'lobby') {
        ws.send(JSON.stringify({ type: 'error', message: 'A corrida já começou nessa sala.' }));
        return;
      }
      if (room.players.size >= MAX_PLAYERS) {
        ws.send(JSON.stringify({ type: 'error', message: 'Sala cheia (máximo 4 jogadores).' }));
        return;
      }
      const busyRoom = findRoomWithUsername(identity.username, clientId);
      if (busyRoom) {
        ws.send(JSON.stringify({ type: 'error', message: 'Esta conta já está em uma sala (código ' + busyRoom.code + '). Feche a outra janela ou aparelho.' }));
        return;
      }
      if (currentRoom) leaveCurrentRoom();

      // Escolhe primeira cor disponível
      const usedColors = new Set(Array.from(room.players.values()).map((p) => p.color));
      const color = PLAYER_COLORS.find((c) => !usedColors.has(c)) || PLAYER_COLORS[0];

      const verifiedLimited = getVerifiedLimitedSet(identity, data.receipts);
      const player = {
        id: clientId,
        ws,
        username: identity.username,
        playerId: identity.playerId,
        verifiedLimited,
        name: identity.username,
        color,
        ready: false,
        isHost: false,
        alive: true,
        distance: 0,
        score: 0,
        y: 0,
        duck: false,
        impl: sanitizeImpl(data.impl),
        custom: validatePlayerCustom(data.custom, verifiedLimited),
      };
      room.players.set(clientId, player);
      currentRoom = room;

      ws.send(JSON.stringify({
        type: 'room_joined',
        code,
        selfId: clientId,
        players: serializePlayers(room),
      }));
      broadcast(room, { type: 'room_update', players: serializePlayers(room) }, clientId);
    }

    else if (data.type === 'toggle_ready') {
      if (!currentRoom || currentRoom.status !== 'lobby') return;
      const p = currentRoom.players.get(clientId);
      if (!p) return;
      p.ready = !p.ready;
      broadcast(currentRoom, { type: 'room_update', players: serializePlayers(currentRoom) });
    }

    else if (data.type === 'start_game') {
      if (!currentRoom || currentRoom.status !== 'lobby') return;
      const p = currentRoom.players.get(clientId);
      if (!p || !p.isHost) return;
      const allReady = Array.from(currentRoom.players.values()).every((pl) => pl.ready);
      if (!allReady) {
        ws.send(JSON.stringify({ type: 'error', message: 'Aguardando todos os jogadores ficarem prontos.' }));
        return;
      }
      currentRoom.status = 'playing';
      currentRoom.seed = Math.floor(Math.random() * 2147483647) + 1;
      currentRoom.startedAt = Date.now();
      currentRoom.startPlayerCount = currentRoom.players.size;
      currentRoom.raceRecorded = false;
      currentRoom.participants = new Map();

      for (const pl of currentRoom.players.values()) {
        pl.alive = true;
        pl.distance = 0;
        pl.score = 0;
        pl.y = 0;
        pl.duck = false;
        pl.impl = null;
        currentRoom.participants.set(pl.id, {
          id: pl.id,
          name: pl.name,
          color: pl.color,
          distance: 0,
          score: 0,
          impl: pl.impl,
          custom: pl.custom,
          disconnected: false,
        });
      }
      broadcast(currentRoom, {
        type: 'game_start',
        seed: currentRoom.seed,
        players: serializePlayers(currentRoom),
      });
    }

    else if (data.type === 'state') {
      if (!currentRoom || currentRoom.status !== 'playing') return;
      const p = currentRoom.players.get(clientId);
      if (!p) return;
      // Identidade (username + skins verificadas) já foi validada na entrada da sala
      const clamped = clampRunMetrics(currentRoom, data.distance, data.score);
      p.distance = clamped.distance;
      p.score = clamped.score;
      p.y = Number(data.y) || 0;
      p.duck = !!data.duck;
      p.impl = sanitizeImpl(data.impl);
      p.alive = data.alive !== false;
      if (data.custom) p.custom = validatePlayerCustom(data.custom, p.verifiedLimited);

      const part = currentRoom.participants && currentRoom.participants.get(clientId);
      if (part) {
        part.distance = Math.max(part.distance, p.distance);
        part.score = Math.max(part.score, p.score);
        part.impl = p.impl;
        if (p.custom) part.custom = p.custom;
      }

      broadcast(currentRoom, {
        type: 'player_state',
        id: clientId,
        distance: p.distance,
        score: p.score,
        y: p.y,
        duck: p.duck,
        impl: p.impl,
        alive: p.alive,
        custom: p.custom || null,
      }, clientId);
    }

    else if (data.type === 'died') {
      if (!currentRoom || currentRoom.status !== 'playing') return;
      const p = currentRoom.players.get(clientId);
      if (!p) return;
      // Identidade (username + skins verificadas) já foi validada na entrada da sala
      p.alive = false;
      const clamped = clampRunMetrics(currentRoom, data.distance, data.score);
      p.distance = Math.max(p.distance, clamped.distance);
      p.score = Math.max(p.score, clamped.score);
      if (data.impl !== undefined) p.impl = sanitizeImpl(data.impl);
      if (data.custom) p.custom = validatePlayerCustom(data.custom, p.verifiedLimited);

      const part = currentRoom.participants && currentRoom.participants.get(clientId);
      if (part) {
        part.distance = Math.max(part.distance, p.distance);
        part.score = Math.max(part.score, p.score);
        part.impl = p.impl;
        if (p.custom) part.custom = p.custom;
      }

      broadcast(currentRoom, {
        type: 'player_died',
        id: clientId,
        distance: p.distance,
        score: p.score,
      }, clientId);
      checkRaceOver(currentRoom);
    }

    else if (data.type === 'back_to_lobby') {
      if (!currentRoom) return;
      if (currentRoom.status === 'finished') {
        currentRoom.status = 'lobby';
        for (const pl of currentRoom.players.values()) {
          pl.ready = pl.isHost;
          pl.alive = true;
          pl.distance = 0;
          pl.score = 0;
        }
        broadcast(currentRoom, { type: 'room_update', players: serializePlayers(currentRoom), backToLobby: true });
      }
    }
  });

  function leaveCurrentRoom() {
    if (!currentRoom) return;
    const room = currentRoom;
    const leavingPlayer = room.players.get(clientId);
    if (room.status === 'playing' && leavingPlayer) {
      const part = room.participants && room.participants.get(clientId);
      if (part) {
        part.disconnected = true;
        part.distance = Math.max(part.distance, leavingPlayer.distance || 0);
        part.score = Math.max(part.score, leavingPlayer.score || 0);
      }
    }
    room.players.delete(clientId);
    currentRoom = null;

    if (room.players.size === 0) {
      if (room.status === 'playing' && !room.raceRecorded) {
        room.raceRecorded = true;
        recordRaceToLeaderboard(room, buildRoomRanking(room));
      }
      rooms.delete(room.code);
      return;
    }

    // Se o host saiu, promove o próximo
    const hasHost = Array.from(room.players.values()).some((p) => p.isHost);
    if (!hasHost) {
      const nextHost = room.players.values().next().value;
      if (nextHost) {
        nextHost.isHost = true;
        nextHost.ready = true;
      }
    }

    broadcast(room, { type: 'room_update', players: serializePlayers(room) });
    if (room.status === 'playing') {
      checkRaceOver(room);
    }
  }

  ws.on('close', () => {
    leaveCurrentRoom();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor Arafer na Obra Multiplayer rodando em http://0.0.0.0:${PORT}`);
});
