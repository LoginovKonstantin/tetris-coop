import './style.css';
import { HEIGHT, landing, MAX_PLAYERS, MIN_PLAYERS, PLAYERS, points, SHAPES, WIDTH } from '../shared/game.js';
import type { Action, Game, Player, Shape } from '../shared/game.js';
import { MAX_NAME_LENGTH } from '../shared/protocol.js';
import type { ClientMessage, RoomState, ServerMessage } from '../shared/protocol.js';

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
const keyActions: Record<string, Action> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'rotate', ArrowDown: 'down', Space: 'drop'
};

type Request = Extract<ClientMessage, { type: 'create' | 'join' }>;
let socket: WebSocket | null = null;
let room: { code: string; player: Player; token: string } | null = null;
let state: RoomState | null = null;
let pending = false;
let error = '';
let retry: number | undefined;
let reconnectUntil = 0;
let copiedTimer: number | undefined;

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
    error = '';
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
      reconnectUntil = 0;
      error = '';
    } else if (message.type === 'state') {
      state = message;
      draw();
    } else {
      error = message.message;
      if (request.type === 'join') sessionStorage.removeItem('duo:' + request.code);
      if (reconnecting) {
        room = null;
        state = null;
      }
      socket = null;
      pending = false;
      current.close();
      draw();
    }
    show();
  });

  current.addEventListener('close', event => {
    if (socket !== current) return;
    socket = null;
    pending = false;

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
      ? 'Игрок подключился в другой вкладке.'
      : 'Связь с сервером потеряна. Попробуй войти снова.';
    room = null;
    state = null;
    draw();
    show();
  });
}

function show(): void {
  const online = Boolean(room && socket?.readyState === WebSocket.OPEN);
  const phase = room ? state?.phase : undefined;
  const active = online && phase === 'playing';
  connection.dataset.online = String(online);
  connection.querySelector('span')!.textContent = online ? 'На связи' : room || pending ? 'Подключение…' : 'Не в комнате';
  overlay.hidden = active;
  invite.hidden = !room;
  element('room-code').textContent = room?.code ?? '';
  element('score').textContent = String(state?.game?.score ?? 0);
  element('lines').textContent = String(state?.game?.lines ?? 0);

  const connected = state?.players.filter(player => player?.connected).length ?? 0;
  element('player-count').textContent = connected + ' / ' + MAX_PLAYERS;
  for (const player of PLAYERS) {
    const member = state?.players[player];
    const yours = room?.player === player;
    const name = member?.name ?? 'Игрок ' + (player + 1);
    roster[player].hidden = !member && player >= MIN_PLAYERS;
    roster[player].querySelector('strong')!.textContent = name;
    roster[player].querySelector('span')!.textContent = yours
      ? 'Твоя фигура'
      : member ? (member.connected ? 'На связи' : 'Нет связи') : 'Свободно';
    previews[player].hidden = roster[player].hidden;
    previews[player].querySelector('span')!.textContent = name;
    previews[player].querySelector('canvas')!.setAttribute('aria-label', 'Следующая фигура: ' + name);
  }

  if (active) return;
  let title = 'Игра для 2–5 игроков';
  let description = 'Введи имя, чтобы создать комнату или войти по коду.';
  let label = 'Создать комнату';
  let disabled = pending;

  if (room && !online) {
    title = 'Связь прервалась';
    description = 'Пробуем вернуться в комнату…';
    label = '';
  } else if (room && (!phase || phase === 'waiting')) {
    title = 'Ждём напарника';
    description = 'Отправь ссылку. Партия начнётся, когда в комнате будет двое.';
    label = 'Копировать ссылку';
  } else if (phase === 'paused') {
    title = 'Пауза';
    description = 'Ждём ещё одного игрока. Осталось ' + Math.max(0, Math.ceil(((state?.resumeUntil ?? Date.now()) - Date.now()) / 1000)) + ' сек.';
    label = 'Копировать ссылку';
  } else if (phase === 'ended') {
    title = 'Партия завершена';
    description = state?.game?.over ? 'Блоки перекрыли место для новой фигуры.' : 'В партии осталось меньше двух игроков.';
    label = connected >= MIN_PLAYERS ? 'Сыграть ещё' : 'Копировать ссылку';
  } else if (pending) {
    title = 'Подключение';
    description = 'Соединяемся с сервером…';
    disabled = true;
  } else if (invitedCode === input.value) {
    title = 'Вход в комнату';
    description = 'Введи имя и нажми «Войти».';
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
  notice.textContent = error;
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
      window.prompt('Ссылка для напарника', link);
      return;
    }
  }
  copy.textContent = 'Ссылка скопирована';
  if (!overlay.hidden && primary.textContent === 'Копировать ссылку') primary.textContent = 'Ссылка скопирована';
  window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    copy.textContent = 'Копировать ссылку';
    show();
  }, 1700);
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

function draw(game: Game | null = state?.game ?? null): void {
  const columns = game?.board[0].length ?? WIDTH;
  if (layout.dataset.columns !== String(columns)) {
    layout.dataset.columns = String(columns);
    layout.dataset.wide = String(columns > WIDTH);
    layout.style.setProperty('--columns', String(columns));
    element('board-size').textContent = columns + ' × ' + HEIGHT;
    canvas.setAttribute('aria-label', 'Общее игровое поле, столбцов: ' + columns + ', рядов: ' + HEIGHT);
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
    const piece = game.active[player];
    if (!piece) continue;
    for (const [x, y] of points(piece)) {
      cell(board, x * size, y * positionY, size, colors[player], own === player);
    }
  }
}

function command(action: Action): void {
  if (state?.phase === 'playing') send({ type: 'input', action });
}

function readName(): string | null {
  const name = nameInput.value.trim();
  nameInput.setCustomValidity(name && name.length <= MAX_NAME_LENGTH ? '' : 'Введи имя длиной до 24 символов.');
  return nameInput.reportValidity() ? name : null;
}

nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));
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
  reconnectUntil = 0;
  send({ type: 'leave' });
  const previous = socket;
  socket = null;
  previous?.close();
  room = null;
  state = null;
  pending = false;
  const url = new URL(location.href);
  url.searchParams.delete('room');
  input.value = '';
  history.replaceState(null, '', url);
  draw();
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
  if (!action || state?.phase !== 'playing' || overlay.hidden === false || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (event.repeat && (action === 'drop' || action === 'rotate')) return;
  command(action);
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-action]')) {
  button.addEventListener('click', () => command(button.dataset.action as Action));
}
new ResizeObserver(() => draw()).observe(canvas);
window.setInterval(() => {
  if (state?.phase === 'paused') show();
}, 250);

nameInput.value = sessionStorage.getItem('duo:name') ?? '';
if (invitedCode && /^[A-Z2-9]{6}$/.test(invitedCode)) {
  input.value = invitedCode;
  const token = sessionStorage.getItem('duo:' + invitedCode);
  if (token) connect({ type: 'join', code: invitedCode, token });
}
show();
