import type { Action, Game, Player } from './game.js';

export type Phase = 'waiting' | 'playing' | 'paused' | 'ended';

export const MAX_NAME_LENGTH = 24;
export const MAX_PENDING_INPUTS = 6;

export interface PlayerInput {
  action: Action;
  sequence: number;
  pieceId: number;
}

export type ClientMessage =
  | { type: 'create'; name: string }
  | { type: 'join'; code: string; token?: string; name?: string }
  | ({ type: 'input' } & PlayerInput)
  | { type: 'restart' }
  | { type: 'leave' };

export interface RoomState {
  type: 'state';
  game: Game | null;
  phase: Phase;
  players: ({ name: string; connected: boolean } | null)[];
  resumeUntil: number | null;
  acknowledged: number[];
}

export type ServerMessage =
  | { type: 'joined'; code: string; player: Player; token: string }
  | { type: 'error'; message: string }
  | RoomState;
