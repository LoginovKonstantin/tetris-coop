import { movePiece } from '../shared/game.js';
import type { Game, Piece, Player } from '../shared/game.js';
import type { PlayerInput } from '../shared/protocol.js';

export function predict(game: Game, player: Player, pending: readonly PlayerInput[]): { game: Game; locks: boolean } {
  const current = game.active[player];
  if (!current || pending.length === 0) return { game, locks: false };

  const view = { ...game, active: [...game.active] };
  for (const input of pending) {
    if (input.pieceId !== current.id) continue;
    const movement = movePiece(view, player, input.action);
    if (!movement) continue;
    view.active[player] = movement.piece;
    if (movement.locks) return { game: view, locks: true };
  }
  return { game: view, locks: false };
}

export interface Motion {
  target: Piece;
  fromX: number;
  fromY: number;
  start: number;
  end: number;
}

export function sample(motion: Motion, time: number): Piece {
  if (time >= motion.end || motion.start === motion.end) return motion.target;
  const progress = Math.max(0, (time - motion.start) / (motion.end - motion.start));
  const eased = 1 - (1 - progress) ** 2;
  return {
    ...motion.target,
    x: motion.fromX + (motion.target.x - motion.fromX) * eased,
    y: motion.fromY + (motion.target.y - motion.fromY) * eased
  };
}

export function aim(previous: Motion | null, target: Piece | null, time: number, duration: number): Motion | null {
  if (!target) return null;
  if (!previous || previous.target.id !== target.id
    || Math.abs(previous.target.x - target.x) + Math.abs(previous.target.y - target.y) > 2
    || duration === 0) {
    return { target, fromX: target.x, fromY: target.y, start: time, end: time };
  }
  if (previous.target.x === target.x && previous.target.y === target.y) {
    return { ...previous, target };
  }
  const from = sample(previous, time);
  return { target, fromX: from.x, fromY: from.y, start: time, end: time + duration };
}
