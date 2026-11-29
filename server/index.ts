import { randomBytes, randomInt } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { ACTIONS, advance, createGame, PLAYERS, TICKS_PER_SECOND } from '../shared/game.js';
import type { Action, Game, Player } from '../shared/game.js';
import type { Phase, ServerMessage } from '../shared/protocol.js';

interface Seat {
  token: string;
  socket: WebSocket | null;
  expires: number;
  inputs: Action[];
}

interface Room {
  code: string;
  phase: Phase;
  game: Game | null;
  seats: [Seat | null, Seat | null];
  resumeUntil: number | null;
}

const rooms = new Map<string, Room>();
const reconnectMs = 30_000;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  try {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = resolve(webRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(resolve(webRoot) + sep)) {
      response.writeHead(404).end();
      return;
    }
    const info = await stat(file);
    if (!info.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': contentTypes[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache'
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(file).on('error', () => response.destroy()).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});

const sockets = new WebSocketServer({ server, path: '/play', maxPayload: 1024 });
const awaitingPong = new Set<WebSocket>();

function send(socket: WebSocket | null | undefined, message: ServerMessage): void {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 128 * 1024) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(message));
}

function broadcast(room: Room): void {
  const message: ServerMessage = {
    type: 'state',
    game: room.game,
    phase: room.phase,
    connected: [Boolean(room.seats[0]?.socket), Boolean(room.seats[1]?.socket)],
    resumeUntil: room.resumeUntil
  };
  for (const seat of room.seats) send(seat?.socket, message);
}

function start(room: Room): void {
  room.game = createGame();
  room.phase = 'playing';
  room.resumeUntil = null;
  for (const seat of room.seats) if (seat) seat.inputs.length = 0;
}

function createRoom(): Room {
  let code: string;
  do {
    code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  const room: Room = { code, phase: 'waiting', game: null, seats: [null, null], resumeUntil: null };
  rooms.set(code, room);
  return room;
}

function expireSeats(room: Room, now: number): boolean {
  let changed = false;
  for (const player of PLAYERS) {
    const seat = room.seats[player];
    if (seat && !seat.socket && seat.expires <= now) {
      room.seats[player] = null;
      changed = true;
    }
  }
  if (room.phase === 'paused' && room.resumeUntil !== null && room.resumeUntil <= now) {
    room.phase = 'ended';
    room.resumeUntil = null;
    changed = true;
  }
  return changed;
}

sockets.on('connection', socket => {
  let membership: { room: Room; player: Player } | null = null;
  const fail = (message: string) => send(socket, { type: 'error', message });

  socket.on('message', (raw, binary) => {
    if (binary) return;
    let message: Record<string, unknown>;
    try {
      const data = JSON.parse(raw.toString());
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      message = data;
    } catch {
      return;
    }

    if (message.type === 'create' || message.type === 'join') {
      if (membership) return;
      const code = typeof message.code === 'string' ? message.code.trim().toUpperCase() : '';
      const room = message.type === 'create' ? createRoom() : rooms.get(code);
      if (!room) return fail('Комната не найдена. Проверь код приглашения.');
      const expired = expireSeats(room, Date.now());
      if (expired) broadcast(room);
      if (message.type === 'join' && !room.seats.some(Boolean)) {
        rooms.delete(room.code);
        return fail('Срок действия комнаты истёк.');
      }
      const reserved = PLAYERS.find(player => room.seats[player]?.token === message.token && room.seats[player]);
      const player = reserved ?? PLAYERS.find(slot => room.seats[slot] === null);
      if (player === undefined) return fail('Оба места в комнате заняты.');

      const previous = room.seats[player]?.socket;
      const token = room.seats[player]?.token ?? randomBytes(24).toString('base64url');
      room.seats[player] = { token, socket, expires: 0, inputs: [] };
      membership = { room, player };
      previous?.close(4001, 'Replaced by resumed connection');

      if (room.seats.every(seat => seat?.socket)) {
        if (room.phase === 'waiting') start(room);
        if (room.phase === 'paused') {
          room.phase = 'playing';
          room.resumeUntil = null;
        }
      }

      send(socket, { type: 'joined', code: room.code, player, token });
      broadcast(room);
      return;
    }

    if (!membership) return;
    const { room, player } = membership;
    const seat = room.seats[player];
    if (seat?.socket !== socket) return;

    if (message.type === 'input' && room.phase === 'playing' && seat.inputs.length < 6) {
      const action = ACTIONS.find(item => item === message.action);
      if (action) seat.inputs.push(action);
    }
    if (message.type === 'leave') {
      room.seats[player] = null;
      membership = null;
      if (room.phase === 'playing' || room.phase === 'paused') {
        room.phase = 'ended';
        room.resumeUntil = null;
      }
      broadcast(room);
      socket.close();
      return;
    }
    if (message.type === 'restart' && room.phase === 'ended' && room.seats.every(item => item?.socket)) {
      start(room);
      broadcast(room);
    }
  });

  socket.on('pong', () => awaitingPong.delete(socket));
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    awaitingPong.delete(socket);
    if (!membership) return;
    const { room, player } = membership;
    const seat = room.seats[player];
    if (seat?.socket !== socket) return;
    seat.socket = null;
    seat.expires = Date.now() + reconnectMs;
    for (const item of room.seats) if (item) item.inputs.length = 0;
    if (room.phase === 'playing') {
      room.phase = 'paused';
      room.resumeUntil = seat.expires;
    }
    broadcast(room);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const expired = expireSeats(room, now);
    if (!room.seats.some(Boolean)) {
      rooms.delete(code);
      continue;
    }

    let changed = expired;
    if (room.phase === 'playing' && room.game) {
      const inputs: [Action | undefined, Action | undefined] = [
        room.seats[0]?.inputs.shift(), room.seats[1]?.inputs.shift()
      ];
      changed = advance(room.game, inputs) || changed;
      if (room.game.over) room.phase = 'ended';
    }
    if (changed) broadcast(room);
  }
}, 1000 / TICKS_PER_SECOND).unref();

setInterval(() => {
  for (const socket of sockets.clients) {
    if (awaitingPong.has(socket)) {
      socket.terminate();
      continue;
    }
    if (socket.readyState === WebSocket.OPEN) {
      awaitingPong.add(socket);
      socket.ping();
    }
  }
}, 5_000).unref();

const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? '127.0.0.1';
server.listen(port, host, () => {
  const address = server.address();
  if (address && typeof address === 'object') {
    console.log('Local: http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + address.port);
  }
});
