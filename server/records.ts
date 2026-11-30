import type { TeamRecord } from '../shared/protocol.js';

export type RecordStore = (candidate: TeamRecord | null) => Promise<TeamRecord | null>;

const refreshInterval = 30_000;
const retryInterval = 15_000;

function isRecord(value: unknown): value is TeamRecord {
  if (!value || typeof value !== 'object') return false;
  const { score, players, achievedAt } = value as Partial<TeamRecord>;
  return typeof score === 'number' && Number.isSafeInteger(score) && score > 0
    && Array.isArray(players) && players.length > 0 && players.every(name => typeof name === 'string' && name.length > 0)
    && typeof achievedAt === 'string' && Number.isFinite(Date.parse(achievedAt));
}

export function sheetsStore(url: string | undefined, token: string | undefined, request = fetch): RecordStore | undefined {
  if (!url && !token) return undefined;
  if (!url || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url) || !token || token.length < 32) {
    console.warn('Set RECORDS_SHEET_URL to the Google Apps Script /exec URL and set RECORDS_SHEET_TOKEN. Using an in-memory record.');
    return undefined;
  }

  return async candidate => {
    const response = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, record: candidate }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error('Sheets request failed');
    const result = await response.json() as { ok?: unknown; record?: unknown } | null;
    if (result?.ok !== true || (result.record !== null && !isRecord(result.record))) {
      throw new Error('Invalid Sheets response');
    }
    if (!result.record) return null;
    const { score, players, achievedAt } = result.record;
    return { score, players, achievedAt };
  };
}

export class Records {
  private best: TeamRecord | null = null;
  private pending: TeamRecord | null = null;
  private running: Promise<void> | null = null;
  private readAfter = 0;
  private retryAfter = 0;

  constructor(
    private readonly store: RecordStore | undefined,
    private readonly changed: (record: TeamRecord) => void
  ) {}

  get current(): TeamRecord | null {
    return this.best;
  }

  get hasPending(): boolean {
    return this.pending !== null;
  }

  offer(score: number, players: readonly string[]): void {
    if (score <= (this.best?.score ?? 0) || !players.length) return;

    const record = { score, players: [...players], achievedAt: new Date().toISOString() };
    this.best = record;
    this.changed(record);
    if (this.store) {
      this.pending = record;
      void this.refresh();
    }
  }

  refresh(): Promise<void> {
    if (this.running) return this.running;
    const now = Date.now();
    if (!this.store || now < this.retryAfter || (!this.pending && now < this.readAfter)) {
      return Promise.resolve();
    }

    const candidate = this.pending;
    this.running = this.store(candidate)
      .then(stored => {
        if (candidate && (!stored || stored.score < candidate.score)) {
          throw new Error('Sheets did not confirm the record');
        }
        if (stored && this.pending && stored.score >= this.pending.score) this.pending = null;
        if (stored && stored.score >= (this.best?.score ?? 0)) {
          const previous = this.best;
          this.best = stored;
          if (stored.score !== previous?.score || stored.achievedAt !== previous.achievedAt
            || stored.players.length !== previous.players.length
            || stored.players.some((name, index) => name !== previous.players[index])) {
            this.changed(stored);
          }
        }
        this.readAfter = Date.now() + refreshInterval;
      })
      .catch(() => {
        this.retryAfter = Date.now() + retryInterval;
        console.warn('Could not sync the game record with Google Sheets. Retrying after a delay.');
      })
      .finally(() => {
        this.running = null;
        if (this.pending && Date.now() >= this.retryAfter) void this.refresh();
      });
    return this.running;
  }
}
