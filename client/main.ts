import './style.css';
import { HEIGHT, landing, MAX_PLAYERS, MIN_PLAYERS, PLAYERS, points, SHAPES, WIDTH } from '../shared/game.js';
import type { Action, Game, Player, Shape } from '../shared/game.js';
import { MAX_NAME_LENGTH, MAX_PENDING_INPUTS } from '../shared/protocol.js';
import type { ClientMessage, PlayerInput, RoomState, ServerMessage, TeamRecord } from '../shared/protocol.js';
import { translate } from './i18n.js';
import type { Language, MessageKey } from './i18n.js';
import { aim, predict, sample } from './motion.js';
import type { Motion } from './motion.js';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const canvas = element<HTMLCanvasElement>('board');
const board = canvas.getContext('2d')!;
const overlay = element('overlay');
const primary = element<HTMLButtonElement>('primary');
const form = element<HTMLFormElement>('join-form');
const input = element<HTMLInputElement>('join-code');
const nameInput = element<HTMLInputElement>('player-name');
const layout = document.querySelector<HTMLElement>('.layout')!;
const notice = element('notice');
const invite = element('invite');
const connection = element('connection');
const copy = element<HTMLButtonElement>('copy');
const languageButtons = document.querySelectorAll<HTMLButtonElement>('[data-language]');
const languageStorageKey = 'tetris-coop:language';
let language: Language = localStorage.getItem(languageStorageKey) === 'en' ? 'en' : 'ru';
const colors = ['#83edc7', '#ff9d88', '#8ebeff', '#ffda75', '#d4a9ff'];
const settled = ['#37534f', '#604a4b', '#384e68', '#5d5037', '#544468'];
const invitedCode = new URLSearchParams(location.search).get('room')?.trim().toUpperCase();

function buildSlots(templateId: string, containerId: string): HTMLElement[] {
  const template = element<HTMLTemplateElement>(templateId);
  const container = element(containerId);
  return PLAYERS.map(player => {
    const slot = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    slot.classList.add('p' + (player + 1));
    container.append(slot);
    return slot;
  });
}

const roster = buildSlots('player-template', 'players');
const previews = buildSlots('preview-template', 'previews');
const playersPanel = element('players-panel');
const nextPanel = element('next-panel');
const recordScore = element('record-score');
const recordTeam = element('record-team');
const copyrightYear = element('copyright-year');
const keyActions: Record<string, Action> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'rotate', ArrowDown: 'down', Space: 'drop'
};

type Request = Extract<ClientMessage, { type: 'create' | 'join' }>;
let socket: WebSocket | null = null;
let room: { code: string; player: Player; token: string } | null = null;
let state: RoomState | null = null;
let record: TeamRecord | null = null;
let recordVersion = 0;
let pending = false;
let error: { key: MessageKey } | { text: string } | null = null;
let retry: number | undefined;
let reconnectUntil = 0;
let copiedTimer: number | undefined;

type RepeatingAction = 'left' | 'right' | 'down';
interface HeldControl {
  action: RepeatingAction;
  nextAt: number;
}

const held = new Map<string, HeldControl>();
const previewShapes: (Shape | null | undefined)[] = [];
const lineFlashDuration = 280;
const lineShakeDuration = 170;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let lineFlashes: { rows: number[]; startedAt: number }[] = [];
let inFlight: PlayerInput[] = [];
let sequence = 0;
let view: Game | null = null;
let predictionLocks = false;
let motion: (Motion | null)[] = PLAYERS.map(() => null);
let frame: number | undefined;
let dirty = true;
let animating = false;

function canPlay(): boolean {
  return Boolean(room && state?.phase === 'playing' && socket?.readyState === WebSocket.OPEN);
}

function requestFrame(): void {
  frame ??= requestAnimationFrame(renderFrame);
}

function refreshView(snap = false, instantDrop = false): void {
  const game = state?.game ?? null;
  const own = room?.player;
  const predicted = game && own !== undefined && canPlay() ? predict(game, own, inFlight) : null;
  view = predicted?.game ?? game;
  predictionLocks = predicted?.locks ?? false;
  const time = performance.now();
  motion = PLAYERS.map(player => {
    const duration = snap || (instantDrop && player === own) ? 0 : player === own ? 55 : 85;
    return aim(motion[player], view?.active[player] ?? null, time, duration);
  });
  dirty = true;
  requestFrame();
}

function receiveState(message: RoomState): void {
  receiveRecord(message.record);
  const previous = state;
  state = message;
  const game = message.game;
  if (!game || !previous?.game || game.tick < previous.game.tick) {
    lineFlashes = [];
  } else if (game.lines > previous.game.lines && game.clearedRows?.length) {
    lineFlashes.push({ rows: game.clearedRows, startedAt: performance.now() });
  }
  const own = room?.player;
  if (message.phase === 'playing' && own !== undefined) {
    const confirmed = message.acknowledged?.[own] ?? sequence;
    inFlight = inFlight.filter(input => input.sequence > confirmed);
  } else {
    inFlight = [];
    held.clear();
  }
  const phaseChanged = previous?.phase !== message.phase;
  refreshView(phaseChanged);
  if (phaseChanged || previous?.resumeUntil !== message.resumeUntil
    || previous?.game?.score !== message.game?.score || previous?.game?.lines !== message.game?.lines
    || PLAYERS.some(player => Boolean(previous?.game?.next[player]) !== Boolean(message.game?.next[player]))
    || message.players.some((player, id) => player?.name !== previous?.players[id]?.name
      || player?.connected !== previous?.players[id]?.connected)) {
    show();
  }
}

function renderFrame(time: number): void {
  frame = undefined;
  if (canPlay() && held.size) {
    const controls = [...held.values()].reverse();
    const horizontal = controls.find(control => control.action !== 'down');
    const vertical = controls.find(control => control.action === 'down');
    const due = horizontal && (!vertical || horizontal.nextAt <= vertical.nextAt) ? horizontal : vertical;
    if (due && time >= due.nextAt) {
      due.nextAt = time + (due.action === 'down' ? 44 : 52);
      if (inFlight.length < 4) command(due.action);
    }
  }
  if (dirty || animating) {
    draw(time);
    dirty = false;
  }
  lineFlashes = lineFlashes.filter(flash => time < flash.startedAt + lineFlashDuration);
  animating = lineFlashes.length > 0 || motion.some(piece => piece && time < piece.end);
  if (animating || held.size) requestFrame();
}

function press(action: Action, key: string): void {
  command(action);
  if (action === 'left' || action === 'right' || action === 'down') {
    held.set(key, { action, nextAt: performance.now() + (action === 'down' ? 75 : 145) });
    requestFrame();
  }
}

function roomUrl(code: string): string {
  const url = new URL(location.href);
  url.search = '';
  url.searchParams.set('room', code);
  return url.toString();
}

function send(message: ClientMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function connect(request: Request, reconnecting = false): void {
  if (!reconnecting) {
    pending = true;
    error = null;
  }
  const current = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/play');
  socket = current;
  show();

  current.addEventListener('open', () => {
    if (socket === current) send(request);
  });

  current.addEventListener('message', event => {
    if (socket !== current) return;
    const message = JSON.parse(event.data) as ServerMessage;
    if (message.type === 'joined') {
      room = { code: message.code, player: message.player, token: message.token };
      sessionStorage.setItem('duo:' + room.code, room.token);
      if (request.name) sessionStorage.setItem('duo:name', request.name);
      history.replaceState(null, '', roomUrl(room.code));
      pending = false;
      sequence = 0;
      inFlight = [];
      lineFlashes = [];
      reconnectUntil = 0;
      error = null;
    } else if (message.type === 'state') {
      receiveState(message);
      return;
    } else {
      error = message.code ? { key: message.code } : { text: message.message };
      if (request.type === 'join') sessionStorage.removeItem('duo:' + request.code);
      if (reconnecting) {
        room = null;
        state = null;
      }
      socket = null;
      pending = false;
      current.close();
      refreshView(true);
    }
    show();
  });

  current.addEventListener('close', event => {
    if (socket !== current) return;
    socket = null;
    pending = false;
    inFlight = [];
    held.clear();
    refreshView(true);

    if (room && event.code !== 4001) {
      const { code, token } = room;
      reconnectUntil ||= Date.now() + 30_000;
      if (Date.now() < reconnectUntil) {
        retry = window.setTimeout(() => connect({ type: 'join', code, token }, true), 900);
        show();
        return;
      }
    }

    if (room) sessionStorage.removeItem('duo:' + room.code);
    error = event.code === 4001
      ? { key: 'otherTab' }
      : { key: 'connectionError' };
    room = null;
    state = null;
    refreshView(true);
    show();
  });
}

function t(key: MessageKey, values?: Record<string, string | number>): string {
  return translate(language, key, values);
}

function showRecord(): void {
  recordScore.textContent = record ? record.score.toLocaleString(language) : '—';
  recordTeam.textContent = record ? record.players.join(', ') : t('emptyRecord');
}

function receiveRecord(value: TeamRecord | null | undefined): void {
  if (!value || value.score < (record?.score ?? 0)) return;
  if (record?.score === value.score && record.achievedAt === value.achievedAt
    && record.players.length === value.players.length
    && record.players.every((name, index) => name === value.players[index])) return;
  record = value;
  recordVersion++;
  showRecord();
}

async function refreshRecord(): Promise<void> {
  const previous = recordVersion;
  try {
    const response = await fetch('/api/record', { cache: 'no-store' });
    if (!response.ok) return;
    const result = await response.json() as { record: TeamRecord | null };
    if (previous === recordVersion || (result.record?.score ?? 0) > (record?.score ?? 0)) {
      receiveRecord(result.record);
    }
  } catch {
    // The next refresh will try again when the server is reachable.
  }
}

function updateCopyrightYear(): void {
  copyrightYear.textContent = String(new Date().getFullYear());
}

function applyLanguage(): void {
  document.documentElement.lang = language;
  document.title = t('brand') + ' ' + t('brandAccent');
  document.querySelector('meta[name="description"]')!.setAttribute('content', t('metaDescription'));
  for (const node of document.querySelectorAll<HTMLElement>('[data-text]')) {
    node.textContent = t(node.dataset.text as MessageKey);
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-label]')) {
    node.setAttribute('aria-label', t(node.dataset.label as MessageKey));
  }
  input.placeholder = t(input.dataset.placeholder as MessageKey);
  input.setCustomValidity('');
  nameInput.setCustomValidity('');
  canvas.setAttribute('aria-label', t('fieldLabel', { columns: view?.board[0].length ?? WIDTH, rows: HEIGHT }));
  for (const button of languageButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.language === language));
  }
  showRecord();
  show();
}

function show(): void {
  const online = Boolean(room && socket?.readyState === WebSocket.OPEN);
  const phase = room ? state?.phase : undefined;
  const active = online && phase === 'playing';
  connection.dataset.online = String(online);
  connection.querySelector('span')!.textContent = t(online ? 'connected' : room || pending ? 'connecting' : 'outsideRoom');
  overlay.hidden = active;
  invite.hidden = !room;
  const copyLabel = t(copiedTimer === undefined ? 'copy' : 'copied');
  copy.textContent = copyLabel;
  element('room-code').textContent = room?.code ?? '';
  element('score').textContent = String(state?.game?.score ?? 0);
  element('lines').textContent = String(state?.game?.lines ?? 0);

  const connected = state?.players.filter(player => player?.connected).length ?? 0;
  element('player-count').textContent = connected + ' / ' + MAX_PLAYERS;
  for (const player of PLAYERS) {
    const member = state?.players[player];
    const yours = room?.player === player;
    roster[player].hidden = !member;
    previews[player].hidden = !member?.connected || !state?.game?.next[player];
    if (!member) continue;
    roster[player].querySelector('strong')!.textContent = member.name;
    roster[player].querySelector('span')!.textContent = t(yours
      ? 'yourPiece'
      : member.connected ? 'connected' : 'disconnected');
    previews[player].querySelector('span')!.textContent = member.name;
    previews[player].querySelector('canvas')!.setAttribute('aria-label', t('nextFor', { name: member.name }));
  }
  playersPanel.hidden = roster.every(slot => slot.hidden);
  nextPanel.hidden = previews.every(slot => slot.hidden);

  if (active) return;
  let title = t('lobbyTitle');
  let description = t('lobbyDescription');
  let label = t('create');
  let disabled = pending;

  if (room && !online) {
    title = t('connectionLost');
    description = t('reconnecting');
    label = '';
  } else if (room && (!phase || phase === 'waiting')) {
    title = t('loadingField');
    description = t('preparingGame');
    label = '';
  } else if (phase === 'paused') {
    title = t('paused');
    const seconds = Math.max(0, Math.ceil(((state?.resumeUntil ?? Date.now()) - Date.now()) / 1000));
    description = t('pauseDescription', { seconds });
    label = copyLabel;
  } else if (phase === 'ended') {
    title = t('ended');
    description = state?.game?.over ? t('endBlocked') : t('endEmpty');
    label = connected >= MIN_PLAYERS ? t('replay') : copyLabel;
  } else if (pending) {
    title = t('connectingTitle');
    description = t('connectingDescription');
    disabled = true;
  } else if (invitedCode === input.value) {
    title = t('joinTitle');
    description = t('joinDescription');
    if (!error) label = '';
  }

  element('headline').textContent = title;
  element('description').textContent = description;
  primary.textContent = label;
  primary.hidden = !label;
  primary.disabled = disabled;
  form.hidden = Boolean(room);
  element('name-field').hidden = Boolean(room);
  nameInput.disabled = pending;
  input.disabled = pending;
  form.querySelector('button')!.disabled = pending;
  notice.textContent = error ? ('key' in error ? t(error.key) : error.text) : '';
  notice.hidden = !error;
}

async function copyInvite(): Promise<void> {
  if (!room) return;
  const link = roomUrl(room.code);
  try {
    await navigator.clipboard.writeText(link);
  } catch {
    const field = document.createElement('textarea');
    field.value = link;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } finally {
      field.remove();
    }
    if (!copied) {
      window.prompt(t('inviteLink'), link);
      return;
    }
  }
  window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    copiedTimer = undefined;
    show();
  }, 1700);
  show();
}

function cell(context: CanvasRenderingContext2D, x: number, y: number, size: number, color: string, outline = false): void {
  const gap = Math.max(1, size * .07);
  const edge = size - 2 * gap;
  context.fillStyle = color;
  context.fillRect(x + gap, y + gap, edge, edge);
  context.fillStyle = '#ffffff24';
  context.fillRect(x + gap, y + gap, edge, Math.max(1, size * .09));
  if (outline) {
    context.strokeStyle = '#f7fffb';
    context.lineWidth = Math.max(1, size * .05);
    context.strokeRect(x + gap + 1, y + gap + 1, edge - 2, edge - 2);
  }
}

function drawPreview(player: Player, shape: Shape | null | undefined): void {
  if (previewShapes[player] === shape) return;
  previewShapes[player] = shape;
  const preview = previews[player].querySelector('canvas')!;
  const context = preview.getContext('2d')!;
  context.clearRect(0, 0, preview.width, preview.height);
  if (!shape) return;
  const cells = SHAPES[shape];
  const xs = cells.map(([x]) => x);
  const ys = cells.map(([, y]) => y);
  const size = 15;
  const left = preview.width / 2 - (Math.min(...xs) + Math.max(...xs) + 1) * size / 2;
  const top = preview.height / 2 - (Math.min(...ys) + Math.max(...ys) + 1) * size / 2;
  for (const [x, y] of cells) cell(context, left + x * size, top + y * size, size, colors[player]);
}

function shakeBoard(time: number): void {
  const latest = lineFlashes.at(-1);
  let transform = '';
  if (latest && !reducedMotion.matches) {
    const progress = Math.max(0, (time - latest.startedAt) / lineShakeDuration);
    if (progress < 1) {
      const offset = -Math.sin(progress * Math.PI * 4) * 4.6 * (1 - progress);
      transform = `translateX(${offset.toFixed(2)}px)`;
    }
  }
  if (canvas.style.transform !== transform) canvas.style.transform = transform;
}

function drawLineFlashes(time: number, width: number, rowHeight: number): void {
  const reduced = reducedMotion.matches;
  for (const flash of lineFlashes) {
    const progress = Math.max(0, (time - flash.startedAt) / lineFlashDuration);
    if (progress >= 1) continue;
    const fade = (1 - progress) ** 1.6;
    const spread = rowHeight * (reduced ? 1 : .52 + 1.35 * progress);

    for (const row of flash.rows) {
      const y = row * rowHeight;
      const center = y + rowHeight / 2;
      const top = center - spread / 2;

      board.fillStyle = `rgba(131, 237, 199, ${.47 * fade})`;
      board.fillRect(0, y, width, rowHeight);

      const pulse = board.createLinearGradient(0, top, 0, top + spread);
      pulse.addColorStop(0, 'rgba(131, 237, 199, 0)');
      pulse.addColorStop(.27, `rgba(131, 237, 199, ${.74 * fade})`);
      pulse.addColorStop(.44, `rgba(246, 255, 251, ${.95 * fade})`);
      pulse.addColorStop(.56, `rgba(246, 255, 251, ${.95 * fade})`);
      pulse.addColorStop(.73, `rgba(131, 237, 199, ${.74 * fade})`);
      pulse.addColorStop(1, 'rgba(131, 237, 199, 0)');
      board.fillStyle = pulse;
      board.fillRect(0, top, width, spread);
    }
  }
}

function draw(time: number): void {
  shakeBoard(time);
  const game = view;
  const columns = game?.board[0].length ?? WIDTH;
  if (layout.dataset.columns !== String(columns)) {
    layout.dataset.columns = String(columns);
    layout.dataset.wide = String(columns > WIDTH);
    layout.style.setProperty('--columns', String(columns));
    element('board-size').textContent = columns + ' × ' + HEIGHT;
    canvas.setAttribute('aria-label', t('fieldLabel', { columns, rows: HEIGHT }));
  }
  const width = Math.round(canvas.clientWidth * window.devicePixelRatio);
  if (!width) return;
  const height = Math.round(width * HEIGHT / columns);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  board.setTransform(width / columns, 0, 0, height / HEIGHT, 0, 0);
  board.fillStyle = '#11151a';
  board.fillRect(0, 0, columns, HEIGHT);
  board.strokeStyle = '#232b35';
  board.lineWidth = .035;
  board.beginPath();
  for (let x = 1; x < columns; x++) { board.moveTo(x, 0); board.lineTo(x, HEIGHT); }
  for (let y = 1; y < HEIGHT; y++) { board.moveTo(0, y); board.lineTo(columns, y); }
  board.stroke();

  for (const player of PLAYERS) drawPreview(player, game?.next[player]);
  if (!game) return;
  // Draw in backing-store pixels so borders remain sharp at different screen densities.
  board.setTransform(1, 0, 0, 1, 0, 0);
  const size = width / columns;
  const positionY = height / HEIGHT;
  for (const [y, row] of game.board.entries()) {
    for (const [x, value] of row.entries()) {
      if (value) cell(board, x * size, y * positionY, size, settled[value - 1]);
    }
  }
  drawLineFlashes(time, width, positionY);
  const own = room?.player;
  const ghost = own === undefined ? null : landing(game, own);
  if (ghost && own !== undefined && state?.phase === 'playing') {
    board.strokeStyle = colors[own] + '80';
    board.lineWidth = Math.max(1, size * .05);
    for (const [x, y] of points(ghost)) {
      board.strokeRect((x + .13) * size, y * positionY + .13 * size, .74 * size, .74 * size);
    }
  }
  for (const player of PLAYERS) {
    const movement = motion[player];
    if (!movement) continue;
    for (const [x, y] of points(sample(movement, time))) {
      cell(board, x * size, y * positionY, size, colors[player], own === player);
    }
  }
}

function command(action: Action): void {
  const player = room?.player;
  const piece = player === undefined ? null : state?.game?.active[player];
  if (!canPlay() || !piece || predictionLocks || inFlight.length >= MAX_PENDING_INPUTS) return;
  const input = { action, sequence: ++sequence, pieceId: piece.id };
  inFlight.push(input);
  send({ type: 'input', ...input });
  refreshView(false, action === 'drop');
}

function readName(): string | null {
  const name = nameInput.value.trim();
  nameInput.setCustomValidity(name && name.length <= MAX_NAME_LENGTH ? '' : t('invalidName'));
  return nameInput.reportValidity() ? name : null;
}

for (const button of languageButtons) {
  button.addEventListener('click', () => {
    language = button.dataset.language === 'en' ? 'en' : 'ru';
    localStorage.setItem(languageStorageKey, language);
    applyLanguage();
  });
}

nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));
nameInput.addEventListener('invalid', () => nameInput.setCustomValidity(t('invalidName')));
input.addEventListener('input', () => input.setCustomValidity(''));
input.addEventListener('invalid', () => input.setCustomValidity(t('invalidCode')));
primary.addEventListener('click', () => {
  if (!room) {
    const name = readName();
    if (name) connect({ type: 'create', name });
  } else if (state?.phase === 'ended' && (state.players.filter(player => player?.connected).length >= MIN_PLAYERS)) {
    send({ type: 'restart' });
  } else {
    void copyInvite();
  }
});
copy.addEventListener('click', () => void copyInvite());
element('leave').addEventListener('click', () => {
  if (room) sessionStorage.removeItem('duo:' + room.code);
  window.clearTimeout(retry);
  window.clearTimeout(copiedTimer);
  copiedTimer = undefined;
  reconnectUntil = 0;
  send({ type: 'leave' });
  const previous = socket;
  socket = null;
  previous?.close();
  room = null;
  state = null;
  pending = false;
  inFlight = [];
  held.clear();
  lineFlashes = [];
  const url = new URL(location.href);
  url.searchParams.delete('room');
  input.value = '';
  history.replaceState(null, '', url);
  refreshView(true);
  show();
});

form.addEventListener('submit', event => {
  event.preventDefault();
  if (pending) return;
  const name = readName();
  if (name) connect({ type: 'join', code: input.value.trim().toUpperCase(), name });
});

document.addEventListener('keydown', event => {
  const action = keyActions[event.code];
  if (!action || !canPlay() || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (!event.repeat) press(action, event.code);
});
document.addEventListener('keyup', event => held.delete(event.code));
window.addEventListener('blur', () => held.clear());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) held.clear();
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-action]')) {
  const action = button.dataset.action as Action;
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !canPlay()) return;
    button.setPointerCapture(event.pointerId);
    press(action, 'pointer-' + event.pointerId);
  });
  for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    button.addEventListener(eventName, event => held.delete('pointer-' + event.pointerId));
  }
  button.addEventListener('click', event => {
    if (event.detail === 0) command(action);
  });
}
new ResizeObserver(() => {
  dirty = true;
  requestFrame();
}).observe(canvas);
window.setInterval(() => {
  if (state?.phase === 'paused') show();
}, 250);

nameInput.value = sessionStorage.getItem('duo:name') ?? '';
if (invitedCode && /^[A-Z2-9]{6}$/.test(invitedCode)) {
  input.value = invitedCode;
  const token = sessionStorage.getItem('duo:' + invitedCode);
  if (token) connect({ type: 'join', code: invitedCode, token });
}
applyLanguage();
updateCopyrightYear();
window.setInterval(updateCopyrightYear, 60_000);
void refreshRecord();
window.setInterval(() => {
  if (!document.hidden) void refreshRecord();
}, 30_000);
