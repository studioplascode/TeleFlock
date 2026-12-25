/*
 * What `useHostQuery` shows while a host takes its time: which of its requests' answers count, and the last answers kept
 * between views. Pure.
 */

/**
 * The requests a view sends for one query (`key`), counted. An answer to an earlier request still shows while a later one
 * is out: a view that asks again faster than its host answers would otherwise never show anything.
 */
export class RequestTurns {
  private key: string | null = null;
  private sent = 0;
  private settled = 0;
  private shown = 0;

  /** The view asks for `key` now (null: nothing): what other queries answer no longer counts. */
  show(key: string | null): void {
    this.key = key;
  }

  /** A request goes out; its number. */
  send(): number {
    return ++this.sent;
  }

  /** Request `n` of `key` answered: null when it no longer counts, else whether a later request is still out. */
  answered(key: string, n: number): { more: boolean } | null {
    this.settled = Math.max(this.settled, n);
    if (this.key !== key || n < this.shown) return null;
    this.shown = n;
    return { more: this.settled < this.sent };
  }

  /** Request `n` of `key` failed: whether to say so. Only the newest one's counts, a later one may still answer. */
  failed(key: string, n: number): boolean {
    this.settled = Math.max(this.settled, n);
    return this.key === key && n === this.sent;
  }
}

export interface KeptAnswer<T> {
  data: T;
  at: number;
}

/** Answers kept for the next view of the same query. At most `max`: the ones answered longest ago go first. */
export class KeptAnswers {
  private readonly byKey = new Map<string, KeptAnswer<unknown>>();

  constructor(private readonly max: number) {}

  /** The key names the host, the method and its params, so what it holds is that method's result (`T`). */
  get<T>(key: string): KeptAnswer<T> | undefined {
    return this.byKey.get(key) as KeptAnswer<T> | undefined;
  }

  put(key: string, data: unknown, at: number): void {
    this.byKey.delete(key);
    this.byKey.set(key, { data, at });
    for (const oldest of this.byKey.keys()) {
      if (this.byKey.size <= this.max) break;
      this.byKey.delete(oldest);
    }
  }
}
