import { randomBytes, randomInt } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { Records, sheetsStore } from './records.js';
import { ACTIONS, addPlayer, advance, createGame, MIN_PLAYERS, PLAYERS, removePlayer, TICKS_PER_SECOND } from '../shared/game.js';
import { MAX_NAME_LENGTH, MAX_PENDING_INPUTS, roomErrorMessages } from '../shared/protocol.js';
import type { Action, Game, Player } from '../shared/game.js';
import type { Phase, PlayerInput, RoomErrorCode, ServerMessage } from '../shared/protocol.js';

interface Seat {
  name: string;
  token: string;
  socket: WebSocket | null;
  expires: number;
  inputs: (PlayerInput | Action)[];
  received: number;
  acknowledged: number;
}

interface Room {
  code: string;
  phase: Phase;
  game: Game | null;
  contributors: Map<string, string>;
  seats: (Seat | null)[];
  resumeUntil: number | null;
}

const rooms = new Map<string, Room>();
const reconnectMs = 30_000;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png'
};

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  try {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (pathname === '/api/record') {
      await records.refresh();
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ record: records.current }));
      return;
    }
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

const records = new Records(
  sheetsStore(process.env.RECORDS_SHEET_URL, process.env.RECORDS_SHEET_TOKEN),
  () => queueMicrotask(() => {
    for (const room of rooms.values()) broadcast(room);
  })
);

function broadcast(room: Room): void {
  const message: ServerMessage = {
    type: 'state',
    game: room.game,
    phase: room.phase,
    players: room.seats.map(seat => seat && { name: seat.name, connected: Boolean(seat.socket) }),
    resumeUntil: room.resumeUntil,
    acknowledged: room.seats.map(seat => seat?.acknowledged ?? 0),
    record: records.current
  };
  for (const seat of room.seats) send(seat?.socket, message);
}

function connectedPlayers(room: Room): Player[] {
  return PLAYERS.filter(player => room.seats[player]?.socket);
}

function syncGamePlayers(room: Room): void {
  if (room.phase !== 'playing' || !room.game) return;
  for (const player of PLAYERS) {
    if (!room.seats[player]?.socket) removePlayer(room.game, player);
  }
  for (const player of connectedPlayers(room)) {
    if (room.game.over) break;
    addPlayer(room.game, player);
  }
  if (room.game.over) room.phase = 'ended';
}

function discardInputs(seat: Seat): void {
  seat.inputs.length = 0;
  seat.acknowledged = seat.received;
}

function start(room: Room): void {
  const previous = room.game;
  room.game = createGame(Math.random, connectedPlayers(room), previous?.board[0].length, previous?.lastPieceId);
  room.phase = 'playing';
  room.resumeUntil = null;
  room.contributors.clear();
  for (const seat of room.seats) if (seat) discardInputs(seat);
}

function createRoom(): Room {
  let code: string;
  do {
    code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  const room: Room = {
    code, phase: 'waiting', game: null, contributors: new Map(),
    seats: PLAYERS.map(() => null), resumeUntil: null
  };
  rooms.set(code, room);
  return room;
}

function expireSeats(room: Room, now: number): boolean {
  let changed = false;
  for (const player of PLAYERS) {
    const seat = room.seats[player];
    if (seat && !seat.socket && seat.expires <= now) {
      room.seats[player] = null;
      if (room.game) removePlayer(room.game, player);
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
  void records.refresh();
  let membership: { room: Room; player: Player } | null = null;
  const fail = (code: RoomErrorCode) => send(socket, { type: 'error', code, message: roomErrorMessages[code] });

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
      const name = typeof message.name === 'string' ? message.name.trim() : '';
      const validName = name.length > 0 && name.length <= MAX_NAME_LENGTH && !/[\p{Cc}\p{Cf}]/u.test(name);
      if (message.type === 'create' && !validName) return fail('invalidName');
      const room = message.type === 'create' ? createRoom() : rooms.get(code);
      if (!room) return fail('roomNotFound');
      const expired = expireSeats(room, Date.now());
      if (expired) broadcast(room);
      if (message.type === 'join' && !room.seats.some(Boolean)) {
        rooms.delete(room.code);
        return fail('roomExpired');
      }
      const reserved = PLAYERS.find(player => room.seats[player]?.token === message.token && room.seats[player]);
      if (reserved === undefined && !validName) return fail('invalidName');
      const player = reserved ?? PLAYERS.find(slot => room.seats[slot] === null);
      if (player === undefined) return fail('roomFull');

      const previous = room.seats[player];
      const token = previous?.token ?? randomBytes(24).toString('base64url');
      room.seats[player] = { name: previous?.name ?? name, token, socket, expires: 0, inputs: [], received: 0, acknowledged: 0 };
      membership = { room, player };
      previous?.socket?.close(4001, 'Replaced by resumed connection');

      if (connectedPlayers(room).length >= MIN_PLAYERS) {
        if (room.phase === 'waiting') start(room);
        if (room.phase === 'paused') {
          room.phase = 'playing';
          room.resumeUntil = null;
        }
      }

      syncGamePlayers(room);
      send(socket, { type: 'joined', code: room.code, player, token });
      broadcast(room);
      return;
    }

    if (!membership) return;
    const { room, player } = membership;
    const seat = room.seats[player];
    if (seat?.socket !== socket) return;

    if (message.type === 'input' && room.phase === 'playing' && seat.inputs.length < MAX_PENDING_INPUTS) {
      const action = ACTIONS.find(item => item === message.action);
      if (!action) return;
      const { sequence, pieceId } = message;
      if (sequence === undefined && pieceId === undefined) {
        // Existing tabs can still play while they reload to pick up prediction support.
        seat.inputs.push(action);
      } else if (typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > seat.received
        && typeof pieceId === 'number' && Number.isSafeInteger(pieceId) && pieceId > 0) {
        seat.received = sequence;
        seat.inputs.push({ action, sequence, pieceId });
      }
      return;
    }
    if (message.type === 'leave') {
      room.seats[player] = null;
      membership = null;
      if (room.game) removePlayer(room.game, player);
      if (connectedPlayers(room).length < MIN_PLAYERS && (room.phase === 'playing' || room.phase === 'paused')) {
        room.phase = 'ended';
        room.resumeUntil = null;
      }
      broadcast(room);
      socket.close();
      return;
    }
    if (message.type === 'restart' && room.phase === 'ended' && connectedPlayers(room).length >= MIN_PLAYERS) {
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
    discardInputs(seat);
    if (room.phase === 'playing' && connectedPlayers(room).length < MIN_PLAYERS) {
      room.phase = 'paused';
      room.resumeUntil = seat.expires;
      for (const item of room.seats) if (item) discardInputs(item);
    }
    syncGamePlayers(room);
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
    const game = room.game;
    if (room.phase === 'playing' && game) {
      const inputs = room.seats.map((seat, player) => {
        if (!seat) return undefined;
        const input = seat.inputs.shift();
        if (!input || typeof input === 'string') return input;
        seat.acknowledged = input.sequence;
        changed = true;
        return input.pieceId === game.active[player]?.id ? input.action : undefined;
      });
      const previousScore = game.score;
      const previousPlacements = [...game.placements];
      if (advance(game, inputs)) {
        changed = true;
        for (const player of PLAYERS) {
          const seat = room.seats[player];
          if (seat && game.placements[player] > previousPlacements[player]) {
            room.contributors.set(seat.token, seat.name);
          }
        }
        if (game.score > previousScore) records.offer(game.score, [...room.contributors.values()]);
      }
      if (game.over) room.phase = 'ended';
    }
    if (changed) broadcast(room);
  }
}, 1000 / TICKS_PER_SECOND).unref();

setInterval(() => {
  if (records.hasPending) void records.refresh();
}, 5000).unref();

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
