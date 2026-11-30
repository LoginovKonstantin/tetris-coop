import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import WebSocket from 'ws';

async function connect(url, context) {
  const socket = new WebSocket(url);
  const messages = [];
  socket.on('message', data => messages.push(JSON.parse(data)));
  context.after(() => socket.terminate());
  await once(socket, 'open');

  return {
    socket,
    send(message) { socket.send(JSON.stringify(message)); },
    async wait(predicate) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const index = messages.findIndex(predicate);
        if (index >= 0) return messages.splice(index, 1)[0];
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('Ожидаемое сообщение не получено: ' + JSON.stringify(messages));
    }
  };
}

async function startServer(context, deterministic = false) {
  const flags = deterministic ? ['--import=data:text/javascript,Math.random%20%3D%20()%20%3D%3E%200'] : [];
  const server = spawn(process.execPath, [...flags, 'dist/node/server/index.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', RECORDS_SHEET_URL: '', RECORDS_SHEET_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  context.after(() => server.kill());
  const output = createInterface({ input: server.stdout });
  const [line] = await once(output, 'line');
  const address = line.replace('Local: ', '');
  const response = await fetch(address);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Тетрис Кооп<\/title>/);
  assert.match(html, /<link rel="icon" href="\/favicon.png"/);
  const favicon = await fetch(new URL('/favicon.png', address));
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await favicon.arrayBuffer()).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  return address.replace('http:', 'ws:') + '/play';
}

test('два сокета играют вместе, а после отключения одного партия продолжается', { timeout: 8000 }, async context => {
  const url = await startServer(context);
  const first = await connect(url, context);
  const second = await connect(url, context);
  first.send({ type: 'create', name: 'Саша' });
  const { code, player: host, token: hostToken } = await first.wait(message => message.type === 'joined');
  assert.equal(host, 0);
  const solo = await first.wait(message => message.phase === 'playing');
  assert.ok(solo.game.active[0]);
  assert.equal(solo.game.active[1], null);
  assert.equal(solo.game.board[0].length, 14);

  second.send({ type: 'join', code, name: 'Маша' });
  const { player: guest, token } = await second.wait(message => message.type === 'joined');
  assert.equal(guest, 1);
  const start = await first.wait(message => message.players?.[1]?.connected);
  assert.deepEqual(await second.wait(message => message.phase === 'playing'), start);

  assert.equal(start.game.board[0].length, 14);
  assert.deepEqual(start.players.slice(0, 2).map(player => player.name), ['Саша', 'Маша']);

  first.send({ type: 'input', action: 'right' });
  second.send({ type: 'input', action: 'left' });
  const moved = await first.wait(message => message.game?.active[0]?.x === 4 && message.game?.active[1]?.x === 9);
  assert.deepEqual(await second.wait(message => message.game?.tick === moved.game.tick), moved);

  const closed = once(second.socket, 'close');
  second.socket.close();
  await closed;
  const soloAgain = await first.wait(message => message.players?.[1]?.connected === false);
  assert.equal(soloAgain.phase, 'playing');
  assert.equal(soloAgain.game.active[1], null);
  first.send({ type: 'input', action: 'left' });
  await first.wait(message => message.game?.tick > soloAgain.game.tick && message.game.active[0]?.x === 3);

  const resumed = await connect(url, context);
  resumed.send({ type: 'join', code, token });
  assert.equal((await resumed.wait(message => message.type === 'joined')).player, 1);
  const resumedState = await resumed.wait(message => message.phase === 'playing');
  assert.equal(resumedState.game.board[0].length, 14);
  assert.equal(resumedState.players[1].name, 'Маша');
  assert.deepEqual(await first.wait(message => message.game?.tick === resumedState.game.tick && message.players?.[1]?.connected), resumedState);
  resumed.send({ type: 'input', action: 'drop' });
  const landed = await first.wait(message => message.game?.board.some(row => row.includes(2)));
  assert.deepEqual(await resumed.wait(message => message.game?.tick === landed.game.tick), landed);

  resumed.send({ type: 'leave' });
  const continuing = await first.wait(message => message.game?.tick >= landed.game.tick && message.players?.[1] === null);
  assert.equal(continuing.phase, 'playing');

  let current = continuing;
  for (let sequence = 1; sequence <= 24 && current.phase === 'playing'; sequence++) {
    first.send({ type: 'input', action: 'drop', sequence, pieceId: current.game.active[0].id });
    current = await first.wait(message => message.acknowledged?.[0] === sequence);
  }
  assert.equal(current.phase, 'ended');
  const lastPieceId = current.game.lastPieceId;
  first.send({ type: 'restart' });
  const restarted = await first.wait(message => message.phase === 'playing' && message.game.tick === 0);
  assert.ok(restarted.game.active[0].id > lastPieceId);
  assert.equal(restarted.game.active[1], null);
  assert.equal(restarted.game.board[0].length, 14);

  const disconnected = once(first.socket, 'close');
  first.socket.close();
  await disconnected;
  await new Promise(resolve => setTimeout(resolve, 850));
  const returnedHost = await connect(url, context);
  returnedHost.send({ type: 'join', code, token: hostToken });
  const restored = await returnedHost.wait(message => message.phase === 'playing');
  assert.deepEqual(restored.game.active[0], restarted.game.active[0]);
  assert.deepEqual(restored.game.board, restarted.game.board);
});

test('игроки могут войти в текущую партию, поле расширяется и сохраняет ширину', { timeout: 8000 }, async context => {
  const url = await startServer(context);
  const host = await connect(url, context);
  host.send({ type: 'create', name: '   ' });
  assert.match((await host.wait(message => message.type === 'error')).message, /имя/);
  host.send({ type: 'create', name: '  Ася  ' });
  const { code } = await host.wait(message => message.type === 'joined');
  await host.wait(message => message.phase === 'playing');
  host.send({ type: 'input', action: 'drop' });
  const solo = await host.wait(message => message.game?.board.some(row => row.includes(1)));

  const guest = await connect(url, context);
  guest.send({ type: 'join', code });
  const invalidJoin = await guest.wait(message => message.type === 'error');
  assert.equal(invalidJoin.code, 'invalidName');
  assert.match(invalidJoin.message, /имя/);
  guest.send({ type: 'join', code, name: 'Лев' });
  const before = await host.wait(message => message.players?.[1]?.connected);
  assert.deepEqual(before.game.board, solo.game.board);
  assert.equal(before.game.active[0].id, solo.game.active[0].id);
  assert.equal(before.game.score, solo.game.score);
  assert.equal(before.game.board[0].length, 14);

  const others = [];
  for (const [index, name] of ['Ким', 'Мира', 'Ли'].entries()) {
    const client = await connect(url, context);
    client.send({ type: 'join', code, name });
    const { player, token } = await client.wait(message => message.type === 'joined');
    assert.equal(player, index + 2);
    const joined = await host.wait(message => message.players?.[player]?.name === name);
    const width = 21 + index * 7;
    assert.equal(joined.phase, 'playing');
    assert.ok(joined.game.board.every(row => row.length === width));
    assert.deepEqual(joined.game.board.map(row => row.slice(0, 14)), before.game.board);
    assert.equal(joined.game.active[player].x, 3 + player * 7);
    assert.deepEqual(await client.wait(message => message.game?.board[0].length === width), joined);
    others.push({ client, player, token });
  }

  const extra = await connect(url, context);
  extra.send({ type: 'join', code, name: 'Ира' });
  assert.match((await extra.wait(message => message.type === 'error')).message, /заняты/);

  const { client, player, token } = others[2];
  client.socket.close();
  const offline = await host.wait(message => message.players?.[player]?.connected === false);
  assert.equal(offline.phase, 'playing');
  assert.equal(offline.game.board[0].length, 35);
  assert.equal(offline.game.active[player], null);
  const returning = await connect(url, context);
  returning.send({ type: 'join', code, token });
  assert.equal((await returning.wait(message => message.type === 'joined')).player, player);
  const back = await returning.wait(message => message.players?.[player]?.connected);
  assert.equal(back.players[player].name, 'Ли');
  assert.equal(back.game.board[0].length, 35);
  assert.ok(back.game.active[player]);

  returning.send({ type: 'leave' });
  await host.wait(message => message.players?.[player] === null && message.game?.board[0].length === 35);
  extra.send({ type: 'join', code, name: 'Ира' });
  assert.equal((await extra.wait(message => message.type === 'joined')).player, player);
  const replacement = await extra.wait(message => message.players?.[player]?.name === 'Ира');
  assert.equal(replacement.phase, 'playing');
  assert.equal(replacement.game.board[0].length, 35);
});

test('сервер подтверждает заблокированный и устаревший ввод, не применяя его к новой фигуре', { timeout: 8000 }, async context => {
  const url = await startServer(context);
  const host = await connect(url, context);
  const guest = await connect(url, context);
  host.send({ type: 'create', name: 'Ася' });
  const { code } = await host.wait(message => message.type === 'joined');
  guest.send({ type: 'join', code, name: 'Лев' });
  const start = await host.wait(message => message.phase === 'playing');
  const pieceId = start.game.active[0].id;
  let sequence = 0;
  for (let command = 0; command < 6; command++) {
    host.send({ type: 'input', action: 'left', sequence: ++sequence, pieceId });
  }
  const wall = await host.wait(message => message.acknowledged?.[0] === sequence);
  assert.equal(wall.game.active[0].id, pieceId);
  assert.equal(wall.game.active[0].x, start.game.active[0].kind === 'Beam' || start.game.active[0].kind === 'Step' || start.game.active[0].kind === 'Fork' ? 1 : 0);

  host.send({ type: 'input', action: 'drop', sequence: ++sequence, pieceId });
  host.send({ type: 'input', action: 'right', sequence: ++sequence, pieceId });
  const next = await host.wait(message => message.acknowledged?.[0] === sequence);
  assert.equal(next.game.active[0].x, 3);
  assert.notEqual(next.game.active[0].id, pieceId);
  assert.deepEqual(await guest.wait(message => message.acknowledged?.[0] === sequence), next);
});

test('рекорд виден вне комнаты и учитывает ушедшего участника, который закреплял фигуры', { timeout: 8000 }, async context => {
  const url = await startServer(context, true);
  const recordUrl = new URL('/api/record', url.replace('ws:', 'http:'));
  const host = await connect(url, context);
  const guest = await connect(url, context);
  assert.deepEqual(await fetch(recordUrl).then(response => response.json()), { record: null });

  host.send({ type: 'create', name: 'Ася' });
  const { code } = await host.wait(message => message.type === 'joined');
  guest.send({ type: 'join', code, name: 'Лев' });
  let current = await host.wait(message => message.players?.[1]?.connected);
  const sequence = [0, 0];

  async function input(client, player, action) {
    const pieceId = current.game.active[player].id;
    client.send({ type: 'input', action, sequence: ++sequence[player], pieceId });
    current = await client.wait(message => message.acknowledged?.[player] === sequence[player]);
  }

  // Fill columns 0–7 with horizontal beams placed by the host.
  for (const direction of ['left', 'right']) {
    await input(host, 0, direction);
    await input(host, 0, direction);
    await input(host, 0, 'drop');
  }
  host.send({ type: 'leave' });
  current = await guest.wait(message => message.game?.tick >= current.game.tick && message.players?.[0] === null);

  // Cover columns 8–11 with a horizontal beam, then 12 and 13 with upright beams.
  await input(guest, 1, 'left');
  await input(guest, 1, 'drop');
  for (const column of [12, 13]) {
    await input(guest, 1, 'rotate');
    while (current.game.active[1].x < column) await input(guest, 1, 'right');
    await input(guest, 1, 'drop');
  }

  assert.equal(current.game.score, 100);
  assert.deepEqual(current.record.players, ['Ася', 'Лев']);
  assert.equal(current.record.score, 100);
  const publicResult = await fetch(recordUrl);
  assert.equal(publicResult.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await publicResult.json(), { record: current.record });
});
