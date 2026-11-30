const COLUMNS_PER_SLOT = 7;
export const MIN_PLAYERS = 1;
export const INITIAL_PLAYER_SLOTS = 2;
export const MAX_PLAYERS = 5;
export const WIDTH = INITIAL_PLAYER_SLOTS * COLUMNS_PER_SLOT;
export const HEIGHT = 22;
export const TICKS_PER_SECOND = 30;
export const ACTIONS = ['left', 'right', 'rotate', 'down', 'drop'] as const;
export type Action = (typeof ACTIONS)[number];
export const PLAYERS = [0, 1, 2, 3, 4] as const;
export type Player = (typeof PLAYERS)[number];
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
  id: number;
  kind: Shape;
  x: number;
  y: number;
  rotation: number;
}

export interface Game {
  board: number[][];
  active: (Piece | null)[];
  next: (Shape | null)[];
  placements: number[];
  tick: number;
  lastPieceId: number;
  score: number;
  lines: number;
  clearedRows: number[];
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
  return cells.some(([x, y]) => y < 0 || y >= HEIGHT || x < 0 || x >= board[y].length || board[y][x] !== 0);
}

function overlaps(first: Point[], second: Point[]): boolean {
  return first.some(([x, y]) => second.some(([otherX, otherY]) => x === otherX && y === otherY));
}

function otherCells(game: Game, player: Player): Point[] {
  return game.active.flatMap((piece, slot) => piece && slot !== player ? points(piece) : []);
}

function fits(game: Game, player: Player, piece: Piece): boolean {
  const cells = points(piece);
  return !hitsBoard(game.board, cells) && !overlaps(cells, otherCells(game, player));
}

function spawn(game: Game, player: Player, random: Random): boolean {
  const kind = game.next[player];
  if (game.active[player] || !kind) return false;
  const piece: Piece = { id: game.lastPieceId + 1, kind, x: 3 + player * COLUMNS_PER_SLOT, y: 1, rotation: 0 };
  const cells = points(piece);
  if (hitsBoard(game.board, cells)) {
    game.over = true;
    return true;
  }
  if (overlaps(cells, otherCells(game, player))) return false;
  game.lastPieceId = piece.id;
  game.active[player] = piece;
  game.next[player] = choose(random);
  return true;
}

export function addPlayer(game: Game, player: Player, random: Random = Math.random): void {
  if (game.next[player]) return;
  const extra = (player + 1) * COLUMNS_PER_SLOT - game.board[0].length;
  if (extra > 0) {
    for (const row of game.board) row.push(...Array<number>(extra).fill(0));
  }
  game.next[player] = choose(random);
  spawn(game, player, random);
}

export function removePlayer(game: Game, player: Player): void {
  game.active[player] = null;
  game.next[player] = null;
}

export function createGame(
  random: Random = Math.random,
  players: readonly Player[] = [0, 1],
  width = WIDTH,
  lastPieceId = 0
): Game {
  const game: Game = {
    board: Array.from({ length: HEIGHT }, () => Array<number>(width).fill(0)),
    active: PLAYERS.map(() => null),
    next: PLAYERS.map(() => null),
    placements: PLAYERS.map(() => 0),
    tick: 0,
    lastPieceId,
    score: 0,
    lines: 0,
    clearedRows: [],
    over: false
  };
  for (const player of players) addPlayer(game, player, random);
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
  game.placements[player]++;
  game.active[player] = null;
}

export function movePiece(game: Game, player: Player, action: Action): { piece: Piece; locks: boolean } | null {
  const piece = game.active[player];
  if (!piece) return null;

  if (action === 'drop') {
    const end = landing(game, player)!;
    const locks = hitsBoard(game.board, points({ ...end, y: end.y + 1 }));
    return locks || end !== piece ? { piece: end, locks } : null;
  }

  if (action === 'down') {
    const below = { ...piece, y: piece.y + 1 };
    if (hitsBoard(game.board, points(below))) return { piece, locks: true };
    return fits(game, player, below) ? { piece: below, locks: false } : null;
  }

  if (action === 'rotate') {
    const rotation = (piece.rotation + 1) % 4;
    for (const offset of [0, -1, 1, -2, 2]) {
      const rotated = { ...piece, rotation, x: piece.x + offset };
      if (fits(game, player, rotated)) return { piece: rotated, locks: false };
    }
    return null;
  }

  const next = { ...piece, x: piece.x + (action === 'left' ? -1 : 1) };
  return fits(game, player, next) ? { piece: next, locks: false } : null;
}

function act(game: Game, player: Player, action: Action): boolean {
  const move = movePiece(game, player, action);
  if (!move) return false;
  if (move.locks) lock(game, player, move.piece);
  else game.active[player] = move.piece;
  return true;
}

function clearRows(game: Game): boolean {
  const cleared: number[] = [];
  const remaining = game.board.filter((row, y) => {
    if (row.includes(0)) return true;
    cleared.push(y);
    return false;
  });
  const count = cleared.length;
  if (count === 0) return false;
  const compacted = [
    ...Array.from({ length: count }, () => Array<number>(game.board[0].length).fill(0)),
    ...remaining
  ];
  if (game.active.some(piece => piece && hitsBoard(compacted, points(piece)))) return false;
  game.board = compacted;
  game.clearedRows = cleared;
  game.lines += count;
  game.score += 100 * count * count;
  return true;
}

export function advance(
  game: Game,
  commands: readonly (Action | undefined)[],
  random: Random = Math.random
): boolean {
  if (game.over) return false;
  game.tick++;
  const players = PLAYERS.filter(player => game.next[player]);
  const offset = players.length ? (game.tick - 1) % players.length : 0;
  const order = [...players.slice(offset), ...players.slice(0, offset)];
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
