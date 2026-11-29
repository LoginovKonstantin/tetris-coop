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

test('два сокета играют в одной комнате и продолжают после переподключения', { timeout: 8000 }, async context => {
  const server = spawn(process.execPath, ['dist/node/server/index.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  context.after(() => server.kill());
  const output = createInterface({ input: server.stdout });
  const [line] = await once(output, 'line');
  const address = line.replace('Local: ', '');
  const response = await fetch(address);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Тетрис Дуо/);

  const url = address.replace('http:', 'ws:') + '/play';
  const first = await connect(url, context);
  const second = await connect(url, context);
  first.send({ type: 'create' });
  const { code, player: host } = await first.wait(message => message.type === 'joined');
  assert.equal(host, 0);
  await first.wait(message => message.phase === 'waiting');

  second.send({ type: 'join', code });
  const { player: guest, token } = await second.wait(message => message.type === 'joined');
  assert.equal(guest, 1);
  const start = await first.wait(message => message.phase === 'playing');
  assert.deepEqual(await second.wait(message => message.phase === 'playing'), start);

  const third = await connect(url, context);
  third.send({ type: 'join', code });
  assert.match((await third.wait(message => message.type === 'error')).message, /заняты/);

  first.send({ type: 'input', action: 'right' });
  second.send({ type: 'input', action: 'left' });
  const moved = await first.wait(message => message.game?.active[0]?.x === 4 && message.game?.active[1]?.x === 9);
  assert.deepEqual(await second.wait(message => message.game?.tick === moved.game.tick), moved);

  const closed = once(second.socket, 'close');
  second.socket.close();
  await closed;
  const paused = await first.wait(message => message.phase === 'paused');
  assert.deepEqual(paused.connected, [true, false]);

  const resumed = await connect(url, context);
  resumed.send({ type: 'join', code, token });
  assert.equal((await resumed.wait(message => message.type === 'joined')).player, 1);
  const resumedState = await resumed.wait(message => message.phase === 'playing');
  assert.deepEqual(resumedState.game, paused.game);
  assert.deepEqual(await first.wait(message => message.phase === 'playing'), resumedState);
  resumed.send({ type: 'input', action: 'drop' });
  const landed = await first.wait(message => message.game?.board.some(row => row.includes(2)));
  assert.deepEqual(await resumed.wait(message => message.game?.tick === landed.game.tick), landed);

  resumed.send({ type: 'leave' });
  await first.wait(message => message.phase === 'ended');
  third.send({ type: 'join', code });
  assert.equal((await third.wait(message => message.type === 'joined')).player, 1);
  await third.wait(message => message.phase === 'ended');
  first.send({ type: 'restart' });
  const restarted = await first.wait(message => message.phase === 'playing');
  assert.equal(restarted.game.tick, 0);
  assert.deepEqual(await third.wait(message => message.phase === 'playing'), restarted);
});
