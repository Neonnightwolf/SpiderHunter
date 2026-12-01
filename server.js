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
      if (!room) { room = { code, players: [], started: false, score: 0, kills: 0 }; rooms.set(code, room); }
      if (room.players.length >= 2) return send(socket, { type: 'error', message: 'Room is full.' });
      player = { id: crypto.randomUUID(), socket, name: String(message.name || `Hunter ${room.players.length + 1}`).slice(0, 24) };
      room.players.push(player);
      socket.room = room;
      socket.player = player;
      send(socket, { type: 'room-joined', playerId: player.id, ...roomInfo(room) });
      broadcast(room, { type: 'lobby-update', ...roomInfo(room) });
      if (room.players.length === 2) {
        room.started = true;
        room.seed = crypto.randomInt(1, 2147483647);
        broadcast(room, { type: 'game-start', seed: room.seed, ...roomInfo(room) });
      }
      return;
    }

    const room = socket.room;
    if (!room || !player) return send(socket, { type: 'error', message: 'Join a room first.' });
    if (message.type === 'ready') {
      player.ready = Boolean(message.ready);
      broadcast(room, { type: 'lobby-update', ...roomInfo(room), ready: room.players.map(p => ({ name: p.name, ready: Boolean(p.ready) })) });
    } else if (message.type === 'shot') {
      broadcast(room, { type: 'player-shot', playerId: player.id, name: player.name, x: Number(message.x), y: Number(message.y) }, socket);
    } else if (message.type === 'score') {
      room.score += Math.max(0, Number(message.points) || 0);
      room.kills += Math.max(0, Number(message.kills) || 0);
      broadcast(room, { type: 'shared-score', score: room.score, kills: room.kills, by: player.name });
    } else if (message.type === 'leave') socket.close();
  });

  socket.on('close', () => {
    const room = socket.room;
    if (!room || !player) return;
    room.players = room.players.filter(item => item !== player);
    room.started = false;
    broadcast(room, { type: 'player-left', name: player.name, ...roomInfo(room) });
    if (!room.players.length) rooms.delete(room.code);
  });
});

server.listen(port, host, () => {
  console.log(`Spider Yard listening on http://${host}:${port}`);
});
