const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const PLAYER_COLORS = ['#f0821e', '#38bdf8', '#4ade80', '#c084fc'];
const MAX_SPEED_PX_S = 610;

const DATA_DIR = path.join(__dirname, 'data');
const LEADERBOARD_FILE = path.join(DATA_DIR, 'leaderboard.json');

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
const server = http.createServer((req, res) => {
  const parsed = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const pathname = parsed.pathname;

  if (pathname === '/' || pathname === '/index.html') {
    const filePath = path.join(__dirname, 'public', 'index.html');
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

  if (req.method === 'GET' && pathname === '/api/leaderboard') {
    const sort = parsed.searchParams.get('sort') || 'distance';
    const player = parsed.searchParams.get('player') || '';
    const limit = parsed.searchParams.get('limit') || '100';
    const payload = getLeaderboardPayload(sort, player, limit);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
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
      const player = {
        id: clientId,
        ws,
        name: sanitizeName(data.name, 'Operador 1'),
        color: PLAYER_COLORS[0],
        ready: true,
        isHost: true,
        alive: true,
        distance: 0,
        score: 0,
        y: 0,
        duck: false,
        impl: sanitizeImpl(data.impl),
        custom: sanitizeCustom(data.custom),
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
      if (currentRoom) leaveCurrentRoom();

      // Escolhe primeira cor disponível
      const usedColors = new Set(Array.from(room.players.values()).map((p) => p.color));
      const color = PLAYER_COLORS.find((c) => !usedColors.has(c)) || PLAYER_COLORS[0];

      const player = {
        id: clientId,
        ws,
        name: sanitizeName(data.name, `Operador ${room.players.size + 1}`),
        color,
        ready: false,
        isHost: false,
        alive: true,
        distance: 0,
        score: 0,
        y: 0,
        duck: false,
        impl: sanitizeImpl(data.impl),
        custom: sanitizeCustom(data.custom),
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
      const clamped = clampRunMetrics(currentRoom, data.distance, data.score);
      p.distance = clamped.distance;
      p.score = clamped.score;
      p.y = Number(data.y) || 0;
      p.duck = !!data.duck;
      p.impl = sanitizeImpl(data.impl);
      p.alive = data.alive !== false;
      if (data.custom) p.custom = sanitizeCustom(data.custom);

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
      p.alive = false;
      const clamped = clampRunMetrics(currentRoom, data.distance, data.score);
      p.distance = Math.max(p.distance, clamped.distance);
      p.score = Math.max(p.score, clamped.score);
      if (data.impl !== undefined) p.impl = sanitizeImpl(data.impl);
      if (data.custom) p.custom = sanitizeCustom(data.custom);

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
