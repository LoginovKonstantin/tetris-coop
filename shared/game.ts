export const WIDTH = 14;
export const HEIGHT = 22;
export const TICKS_PER_SECOND = 30;
export const ACTIONS = ['left', 'right', 'rotate', 'down', 'drop'] as const;
export type Action = (typeof ACTIONS)[number];
export type Player = 0 | 1;
export const PLAYERS: readonly Player[] = [0, 1];
export type Point = readonly [number, number];
export type Shape = 'Beam' | 'Step' | 'Corner' | 'Fork' | 'Square' | 'Tall' | 'Offset';

export const SHAPES: Record<Shape, readonly Point[]> = {
  Beam: [[-1, 0], [0, 0], [1, 0], [2, 0]],
  Step: [[-1, 0], [0, 0], [0, 1], [1, 1]],
  Corner: [[0, -1], [0, 0], [0, 1], [1, 1]],
  Fork: [[-1, 0], [0, 0], [1, 0], [0, 1], [0, 2]],
  Square: [[0, 0], [1, 0], [0, 1], [1, 1]],
  Tall: [[0, -1], [0, 0], [0, 1], [0, 2], [1, 2]],
  Offset: [[0, -1], [0, 0], [1, 0]]
};

export interface Piece {
  kind: Shape;
  x: number;
  y: number;
  rotation: number;
}

export interface Game {
  board: number[][];
  active: [Piece | null, Piece | null];
  next: [Shape, Shape];
  tick: number;
  score: number;
  lines: number;
  over: boolean;
}

const SHAPE_NAMES = Object.keys(SHAPES) as Shape[];
type Random = () => number;

function choose(random: Random): Shape {
  return SHAPE_NAMES[Math.floor(random() * SHAPE_NAMES.length)];
}

export function points(piece: Piece): Point[] {
  return SHAPES[piece.kind].map(([startX, startY]) => {
    let x = startX;
    let y = startY;
    for (let turn = 0; turn < piece.rotation && piece.kind !== 'Square'; turn++) {
      [x, y] = [-y, x];
    }
    return [piece.x + x, piece.y + y];
  });
}

function hitsBoard(board: number[][], cells: Point[]): boolean {
  return cells.some(([x, y]) => x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT || board[y][x] !== 0);
}

function overlaps(first: Point[], second: Point[]): boolean {
  return first.some(([x, y]) => second.some(([otherX, otherY]) => x === otherX && y === otherY));
}

function otherCells(game: Game, player: Player): Point[] {
  const other = game.active[1 - player];
  return other ? points(other) : [];
}

function fits(game: Game, player: Player, piece: Piece): boolean {
  const cells = points(piece);
  return !hitsBoard(game.board, cells) && !overlaps(cells, otherCells(game, player));
}

function spawn(game: Game, player: Player, random: Random): boolean {
  if (game.active[player]) return false;
  const piece: Piece = { kind: game.next[player], x: player === 0 ? 3 : 10, y: 1, rotation: 0 };
  const cells = points(piece);
  if (hitsBoard(game.board, cells)) {
    game.over = true;
    return true;
  }
  if (overlaps(cells, otherCells(game, player))) return false;
  game.active[player] = piece;
  game.next[player] = choose(random);
  return true;
}

export function createGame(random: Random = Math.random): Game {
  const game: Game = {
    board: Array.from({ length: HEIGHT }, () => Array<number>(WIDTH).fill(0)),
    active: [null, null],
    next: [choose(random), choose(random)],
    tick: 0,
    score: 0,
    lines: 0,
    over: false
  };
  for (const player of PLAYERS) spawn(game, player, random);
  return game;
}

export function landing(game: Game, player: Player): Piece | null {
  let piece = game.active[player];
  if (!piece) return null;
  while (fits(game, player, { ...piece, y: piece.y + 1 })) {
    piece = { ...piece, y: piece.y + 1 };
  }
  return piece;
}

function lock(game: Game, player: Player, piece: Piece): void {
  for (const [x, y] of points(piece)) game.board[y][x] = player + 1;
  game.active[player] = null;
}

function act(game: Game, player: Player, action: Action): boolean {
  const piece = game.active[player];
  if (!piece) return false;

  if (action === 'drop') {
    const end = landing(game, player)!;
    const below = points({ ...end, y: end.y + 1 });
    if (hitsBoard(game.board, below)) {
      lock(game, player, end);
      return true;
    }
    game.active[player] = end;
    return end.y !== piece.y;
  }

  if (action === 'down') {
    const below = { ...piece, y: piece.y + 1 };
    if (hitsBoard(game.board, points(below))) {
      lock(game, player, piece);
      return true;
    }
    if (!fits(game, player, below)) return false;
    game.active[player] = below;
    return true;
  }

  const next = { ...piece };
  if (action === 'rotate') {
    next.rotation = (next.rotation + 1) % 4;
    for (const offset of [0, -1, 1, -2, 2]) {
      const rotated = { ...next, x: next.x + offset };
      if (fits(game, player, rotated)) {
        game.active[player] = rotated;
        return true;
      }
    }
    return false;
  }

  next.x += action === 'left' ? -1 : 1;
  if (!fits(game, player, next)) return false;
  game.active[player] = next;
  return true;
}

function clearRows(game: Game): boolean {
  const remaining = game.board.filter(row => row.some(cell => cell === 0));
  const count = HEIGHT - remaining.length;
  if (count === 0) return false;
  const compacted = [
    ...Array.from({ length: count }, () => Array<number>(WIDTH).fill(0)),
    ...remaining
  ];
  if (game.active.some(piece => piece && hitsBoard(compacted, points(piece)))) return false;
  game.board = compacted;
  game.lines += count;
  game.score += 100 * count * count;
  return true;
}

export function advance(
  game: Game,
  commands: readonly [Action | undefined, Action | undefined],
  random: Random = Math.random
): boolean {
  if (game.over) return false;
  game.tick++;
  const order: readonly Player[] = game.tick % 2 === 1 ? PLAYERS : [1, 0];
  const gravity = game.tick % 24 === 0;
  let changed = false;

  for (const player of order) {
    const command = commands[player];
    if (command) changed = act(game, player, command) || changed;
  }
  if (gravity) {
    // Let the lower figure move first when both figures are falling.
    const falling = [...order].sort((a, b) => (game.active[b]?.y ?? -1) - (game.active[a]?.y ?? -1));
    for (const player of falling) {
      if (commands[player] !== 'down' && commands[player] !== 'drop') {
        changed = act(game, player, 'down') || changed;
      }
    }
  }

  changed = clearRows(game) || changed;
  for (const player of order) {
    if (game.over) break;
    changed = spawn(game, player, random) || changed;
  }
  return changed;
}
