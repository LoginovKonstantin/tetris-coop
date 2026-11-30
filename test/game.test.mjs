import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlayer, advance, createGame, HEIGHT, removePlayer } from '../dist/node/shared/game.js';

test('конфликт за клетку разрешается в порядке игрового шага', () => {
  for (const tick of [0, 1]) {
    const game = createGame(() => 0);
    game.tick = tick;
    game.active = [
      { kind: 'Square', x: 4, y: 5, rotation: 0 },
      { kind: 'Square', x: 7, y: 5, rotation: 0 }
    ];
    advance(game, ['right', 'left']);
    assert.deepEqual(game.active.map(piece => piece.x), tick === 0 ? [5, 7] : [4, 6]);
  }
});

test('сброс на активную фигуру останавливает движение без закрепления', () => {
  const game = createGame(() => 0);
  game.active = [
    { kind: 'Square', x: 6, y: 2, rotation: 0 },
    { kind: 'Square', x: 6, y: 10, rotation: 0 }
  ];
  advance(game, ['drop', undefined]);
  assert.equal(game.active[0].y, 8);
  assert.ok(game.board.every(row => row.every(cell => cell === 0)));
  advance(game, [undefined, 'drop'], () => 0);
  advance(game, ['drop', undefined], () => 0);
  assert.equal(game.board[HEIGHT - 3][6], 1);
  assert.equal(game.board[HEIGHT - 1][6], 2);
});

test('очистка ряда откладывается до безопасного сдвига', () => {
  const game = createGame(() => 0);
  game.board[18][3] = 2;
  game.board[20].fill(1);
  game.active[0] = { kind: 'Beam', x: 4, y: 19, rotation: 0 };
  assert.equal(advance(game, [undefined, undefined]), false);
  assert.equal(game.lines, 0);

  advance(game, ['right', undefined]);
  assert.equal(game.lines, 1);
  assert.equal(game.score, 100);
  assert.equal(game.board[19][3], 2);
});

test('линии очищаются на всю расширенную ширину, даже когда дополнительный слот пуст', () => {
  const game = createGame(() => 0);
  addPlayer(game, 2, () => 0);
  removePlayer(game, 2);
  game.board[HEIGHT - 1].fill(1, 0, 14);
  advance(game, []);
  assert.equal(game.lines, 0);
  game.board[HEIGHT - 1].fill(2, 14);
  advance(game, []);
  assert.equal(game.lines, 1);
  assert.ok(game.board.every(row => row.length === 21));
  assert.equal(game.active[2], null);
});
