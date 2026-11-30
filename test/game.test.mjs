import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aim, predict, sample } from '../dist/node/client/motion.js';
import { addPlayer, advance, createGame, HEIGHT, removePlayer } from '../dist/node/shared/game.js';

test('конфликт за клетку разрешается в порядке игрового шага', () => {
  for (const tick of [0, 1]) {
    const game = createGame(() => 0);
    game.tick = tick;
    game.active = [
      { id: 1, kind: 'Square', x: 4, y: 5, rotation: 0 },
      { id: 2, kind: 'Square', x: 7, y: 5, rotation: 0 }
    ];
    advance(game, ['right', 'left']);
    assert.deepEqual(game.active.map(piece => piece.x), tick === 0 ? [5, 7] : [4, 6]);
  }
});

test('сброс на активную фигуру останавливает движение без закрепления', () => {
  const game = createGame(() => 0);
  game.active = [
    { id: 1, kind: 'Square', x: 6, y: 2, rotation: 0 },
    { id: 2, kind: 'Square', x: 6, y: 10, rotation: 0 }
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
  game.active[0] = { id: 1, kind: 'Beam', x: 4, y: 19, rotation: 0 };
  assert.equal(advance(game, [undefined, undefined]), false);
  assert.equal(game.lines, 0);
  assert.deepEqual(game.clearedRows, []);

  advance(game, ['right', undefined]);
  assert.equal(game.lines, 1);
  assert.equal(game.score, 100);
  assert.deepEqual(game.clearedRows, [20]);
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
  game.board[HEIGHT - 2].fill(1);
  advance(game, []);
  assert.equal(game.lines, 2);
  assert.deepEqual(game.clearedRows, [HEIGHT - 2, HEIGHT - 1]);
  assert.ok(game.board.every(row => row.length === 21));
  assert.equal(game.active[2], null);
});

test('локальное предсказание не меняет поле, соблюдает столкновения и пропускает старую фигуру', () => {
  const game = createGame(() => 0);
  const piece = game.active[0];
  const input = { sequence: 1, action: 'right', pieceId: piece.id };
  const moved = predict(game, 0, [input]);
  assert.equal(moved.game.active[0].x, piece.x + 1);
  assert.equal(game.active[0].x, piece.x);
  const dropped = predict(game, 0, [input, { ...input, sequence: 2, action: 'drop' }]);
  assert.equal(dropped.locks, true);
  assert.equal(dropped.game.active[0].y, HEIGHT - 1);
  assert.ok(game.board.every(row => row.every(cell => cell === 0)));

  game.board[piece.y][piece.x + 3] = 2;
  assert.equal(predict(game, 0, [input]).game.active[0].x, piece.x);
  assert.equal(predict(game, 0, [{ ...input, pieceId: piece.id + 1 }]).game.active[0].x, piece.x);
});

test('анимация сохраняет промежуточную позицию, а новая фигура появляется сразу', () => {
  const game = createGame(() => 0);
  const piece = game.active[0];
  const initial = aim(null, piece, 0, 55);
  const movement = aim(initial, { ...piece, x: piece.x + 1 }, 10, 55);
  const middle = sample(movement, 30);
  assert.ok(middle.x > piece.x && middle.x < piece.x + 1);
  const changed = aim(movement, { ...piece, x: piece.x + 2 }, 30, 55);
  assert.equal(sample(changed, 30).x, middle.x);
  const confirmed = aim(changed, changed.target, 50, 55);
  assert.equal(confirmed.end, changed.end);
  assert.equal(sample(confirmed, 85).x, piece.x + 2);
  const replacement = { ...piece, id: piece.id + 10 };
  assert.deepEqual(sample(aim(changed, replacement, 50, 55), 50), replacement);
});
