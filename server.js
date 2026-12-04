const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const root = __dirname;
const port = Number(process.env.PORT) || 10000;
const host = '0.0.0.0';
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.wav': 'audio/wav',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};
const rooms = new Map();
const waveSizes = [20, 8, 1];
const waveDuration = 90;
const maxActiveSpiders = 6;
const spiderSpawnInterval = 850;

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function makeRoomCode() {
  let code;
  do code = crypto.randomBytes(3).toString('hex').toUpperCase(); while (rooms.has(code));
  return code;
}

function broadcast(room, message, except) {
  for (const player of room.players) if (player.socket !== except) send(player.socket, message);
}

function roomInfo(room) {
  return { room: room.code, players: room.players.length, maxPlayers: 2, started: room.started };
}

function lobbyInfo(room) {
  return { ...roomInfo(room), ready: room.players.map(player => ({ id: player.id, name: player.name, ready: Boolean(player.ready) })) };
}

function queueRoomStart(room) {
  if (room.started || room.countdownTimer || room.players.length < 2 || !room.players.every(player => player.ready)) return;
  broadcast(room, { type: 'countdown', seconds: 3, ...lobbyInfo(room) });
  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (room.players.length === 2 && room.players.every(player => player.ready) && !room.started) startRoom(room);
  }, 3000);
}

function spawnWave(room) {
  const count = waveSizes[room.wave - 1];
  room.spiders = [];
  room.spawnQueue = Array.from({ length: count }, (_, index) => {
    const boss = room.wave === 3;
    const type = boss ? 'boss' : room.wave === 2 ? (index % 3 === 0 ? 'armored' : index % 2 === 0 ? 'runner' : 'normal') : index % 5 === 0 ? 'armored' : index % 3 === 0 ? 'runner' : 'normal';
    const maxHp = boss ? 8 : type === 'armored' ? 2 : 1;
    return {
      id: `${room.wave}-${room.seed}-${index}`,
      x: boss ? 0.5 : 0.18 + (index % 4) * 0.213,
      y: boss ? 0.56 : 0.04 - index * 0.015,
      z: boss ? 0.1 : 0,
      spawnOrder: index,
      attacked: false,
      nextAttackAt: 0,
      type,
      hp: maxHp,
      maxHp,
      phase: index * 1.7 + room.seed % 100,
      speed: (type === 'runner' ? 0.16 : 0.12) * (room.wave === 2 ? 1.25 : 1)
    };
  });
  room.nextSpawnAt = Date.now();
}

function releaseQueuedSpiders(room, now) {
  if (!room.spawnQueue.length || room.spiders.length >= maxActiveSpiders || now < room.nextSpawnAt) return;
  room.spiders.push(room.spawnQueue.shift());
  room.nextSpawnAt = now + (room.wave === 3 ? 0 : spiderSpawnInterval);
}

function snapshot(room) {
  return {
    type: 'state', wave: room.wave, time: Math.max(0, Math.ceil(room.time)),
    score: room.score, kills: room.kills,
    spiders: room.spiders.map(({ id, x, y, z, type, hp, maxHp, spawnOrder, attacked }) => ({ id, x, y, z, type, hp, maxHp, spawnOrder, attacked }))
  };
}

function startRoom(room) {
  room.started = true;
  room.players.forEach(player => { player.ready = false; });
  room.defeated = new Set();
  room.startAt = Date.now() + 1200;
  room.seed = crypto.randomInt(1, 2147483647);
  room.wave = 1;
  room.time = waveDuration;
  room.score = 0;
  room.kills = 0;
  spawnWave(room);
  broadcast(room, { type: 'game-start', seed: room.seed, startAt: room.startAt, ...roomInfo(room) });
  releaseQueuedSpiders(room, Date.now());
  broadcast(room, snapshot(room));
}

function tickRoom(room) {
  if (!room.started) return;
  const now = Date.now();
  releaseQueuedSpiders(room, now);
  room.time -= 0.1;
  for (const spider of room.spiders) {
    if (spider.type === 'boss') {
      const phase2 = spider.hp <= 4;
      spider.x = 0.5 + Math.sin(Date.now() * (phase2 ? 0.0012 : 0.00075) + spider.phase) * (phase2 ? 0.31 : 0.24);
      spider.y = 0.56 + Math.sin(Date.now() * (phase2 ? 0.0022 : 0.0017) + spider.phase) * (phase2 ? 0.17 : 0.12);
      spider.z = 0.1 + Math.sin(Date.now() * (phase2 ? 0.0017 : 0.0012) + spider.phase) * (phase2 ? 0.42 : 0.32);
    } else if (!spider.attacked || Date.now() >= spider.nextAttackAt) {
      spider.y = Math.min(0.96, spider.y + spider.speed * 0.1);
      const laneX = 0.2 + (spider.spawnOrder % 4) * 0.2;
      const targetX = room.playerX ?? 0.5;
      const followOffset = (laneX - 0.5) * 0.35;
      const organicX = Math.sin((spider.y - 0.04) * Math.PI * 6 + spider.phase) * 0.13 + Math.sin((spider.y - 0.04) * Math.PI * 3.2 + spider.phase * 1.7) * 0.045;
      spider.x = Math.max(0.08, Math.min(0.92, targetX + followOffset + organicX));
      spider.z = Math.min(0.9, spider.y * 0.95);
    }
  }
  const attacker = room.spiders.filter(spider => spider.type !== 'boss' && (!spider.attacked || Date.now() >= spider.nextAttackAt)).sort((a, b) => a.spawnOrder - b.spawnOrder)[0];
  if (attacker && attacker.y >= 0.88) {
    attacker.attacked = true;
    attacker.nextAttackAt = Date.now() + 2000;
    broadcast(room, { type: 'spider-attack', spiderId: attacker.id, damage: 1 });
  }
  if (room.time <= 0) {
    room.started = false;
    return broadcast(room, { type: 'game-over', won: false, score: room.score });
  }
  if (!room.spiders.length && !room.spawnQueue.length) {
    if (room.wave >= 3) {
      room.started = false;
      return broadcast(room, { type: 'game-over', won: true, score: room.score });
    }
    room.wave += 1;
    room.time = waveDuration;
    spawnWave(room);
    broadcast(room, { type: 'wave-start', wave: room.wave });
  }
  broadcast(room, snapshot(room));
}

const server = http.createServer((request, response) => {
  const requestPath = decodeURIComponent((request.url || '/').split('?')[0]);
  const relativePath = requestPath === '/' ? '/index.html' : requestPath;
  const filePath = path.resolve(root, `.${relativePath}`);

  if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }

  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }

    response.writeHead(200, {
      'Content-Type': mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(response);
  });
});

const serverSocket = new WebSocket.Server({ server, path: '/ws' });

serverSocket.on('connection', socket => {
  let player = null;

  socket.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return send(socket, { type: 'error', message: 'Invalid message.' }); }

    if (message.type === 'create-room' || message.type === 'join-room') {
      const code = message.type === 'create-room' ? makeRoomCode() : String(message.room || '').trim().toUpperCase();
      let room = rooms.get(code);
      if (message.type === 'join-room' && !room) return send(socket, { type: 'error', message: 'Room not found.' });
      if (!room) { room = { code, players: [], started: false, score: 0, kills: 0, playerX: 0.5 }; rooms.set(code, room); }
      if (room.players.length >= 2) return send(socket, { type: 'error', message: 'Room is full.' });
      player = { id: crypto.randomUUID(), socket, name: String(message.name || `Hunter ${room.players.length + 1}`).slice(0, 24) };
      room.players.push(player);
      socket.room = room;
      socket.player = player;
      send(socket, { type: 'room-joined', playerId: player.id, ...roomInfo(room) });
      send(socket, { type: 'lobby-update', ...lobbyInfo(room) });
      broadcast(room, { type: 'lobby-update', ...lobbyInfo(room) }, socket);
      return;
    }

    const room = socket.room;
    if (!room || !player) return send(socket, { type: 'error', message: 'Join a room first.' });
    if (message.type === 'restart') {
      if (room.players.length < 2) return send(socket, { type: 'error', message: 'Waiting for another hunter.' });
      if (!room.started) {
        player.ready = true;
        broadcast(room, { type: 'lobby-update', ...lobbyInfo(room) });
        queueRoomStart(room);
      } else send(socket, { type: 'error', message: 'The other hunter is still playing.' });
    } else if (message.type === 'room-status') {
      send(socket, { type: 'lobby-update', ...lobbyInfo(room) });
    } else if (message.type === 'defeated') {
      room.defeated ??= new Set();
      room.defeated.add(player.id);
      if (room.defeated.size >= room.players.length) {
        room.started = false;
        broadcast(room, { type: 'game-over', won: false, score: room.score });
      }
    } else if (message.type === 'ready') {
      player.ready = Boolean(message.ready);
      broadcast(room, { type: 'lobby-update', ...lobbyInfo(room) });
      queueRoomStart(room);
    } else if (message.type === 'shot') {
      const shotX = Math.max(0, Math.min(1, Number(message.x) || 0));
      const shotY = Math.max(0, Math.min(1, Number(message.y) || 0));
      let target = room.spiders.find(spider => spider.id === String(message.targetId || '')) || null;
      if (!target) {
        let bestDistance = 0.16;
        for (const spider of room.spiders) {
          const screenY = spider.type === 'boss' ? 0.45 : 0.24 + spider.y * 0.72;
          const distance = Math.hypot(spider.x - shotX, screenY - shotY);
          if (distance < bestDistance) { bestDistance = distance; target = spider; }
        }
      }
      let points = 0;
      let killed = false;
      if (target) {
        target.hp -= message.piercing ? 2 : 1;
        if (target.hp <= 0) {
          room.spiders = room.spiders.filter(spider => spider !== target);
          room.kills += 1;
          killed = true;
          points = target.type === 'boss' ? 1000 : target.type === 'armored' ? 200 : target.type === 'runner' ? 150 : 100;
          room.score += points;
        }
      }
      broadcast(room, { type: 'player-shot', playerId: player.id, name: player.name, x: shotX, y: shotY, hit: Boolean(target), killed, points });
      broadcast(room, snapshot(room));
    } else if (message.type === 'position') {
      const positionX = Number(message.x);
      if (Number.isFinite(positionX)) {
        room.playerX = Math.max(0.18, Math.min(0.82, positionX));
        broadcast(room, { type: 'player-position', x: room.playerX });
      }
    } else if (message.type === 'repel') {
      const now = Date.now();
      const graceMs = room.wave === 1 ? 90000 : 2000;
      room.spiders.forEach(spider => {
        if (spider.type !== 'boss') {
          spider.y = Math.max(0.04, spider.y - 0.3);
          spider.z = Math.min(0.9, spider.y * 0.95);
          spider.attacked = false;
          spider.nextAttackAt = now + graceMs;
        }
      });
      broadcast(room, { type: 'repel-spiders' });
      broadcast(room, snapshot(room));
    } else if (message.type === 'leave') socket.close();
  });

  socket.on('close', () => {
    const room = socket.room;
    if (!room || !player) return;
    if (room.countdownTimer) { clearTimeout(room.countdownTimer); room.countdownTimer = null; }
    room.players = room.players.filter(item => item !== player);
    room.started = false;
    broadcast(room, { type: 'player-left', name: player.name, ...lobbyInfo(room) });
    if (!room.players.length) rooms.delete(room.code);
  });
});

setInterval(() => {
  for (const room of rooms.values()) tickRoom(room);
}, 100);

server.listen(port, host, () => {
  console.log(`Spider Yard listening on http://${host}:${port}`);
});
