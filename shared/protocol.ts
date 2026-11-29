import type { Action, Game, Player } from './game.js';

export type Phase = 'waiting' | 'playing' | 'paused' | 'ended';

export type ClientMessage =
  | { type: 'create' }
  | { type: 'join'; code: string; token?: string }
  | { type: 'input'; action: Action }
  | { type: 'restart' }
  | { type: 'leave' };

export interface RoomState {
  type: 'state';
  game: Game | null;
  phase: Phase;
  connected: [boolean, boolean];
  resumeUntil: number | null;
}

export type ServerMessage =
  | { type: 'joined'; code: string; player: Player; token: string }
  | { type: 'error'; message: string }
  | RoomState;
