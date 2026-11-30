import type { Action, Game, Player } from './game.js';

export type Phase = 'waiting' | 'playing' | 'paused' | 'ended';

export const MAX_NAME_LENGTH = 24;
export const MAX_PENDING_INPUTS = 6;

export const roomErrorMessages = {
  invalidName: 'Введи имя длиной до 24 символов.',
  roomNotFound: 'Комната не найдена. Проверь код приглашения.',
  roomExpired: 'Срок действия комнаты истёк.',
  roomFull: 'Все места в комнате заняты.'
} as const;

export type RoomErrorCode = keyof typeof roomErrorMessages;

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

export interface TeamRecord {
  score: number;
  players: string[];
  achievedAt: string;
}

export interface RoomState {
  type: 'state';
  game: Game | null;
  phase: Phase;
  players: ({ name: string; connected: boolean } | null)[];
  resumeUntil: number | null;
  acknowledged: number[];
  record?: TeamRecord | null;
}

export type ServerMessage =
  | { type: 'joined'; code: string; player: Player; token: string }
  | { type: 'error'; message: string; code?: RoomErrorCode }
  | RoomState;
