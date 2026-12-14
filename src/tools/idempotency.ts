import { createHash } from "node:crypto";
import { CoreError } from "../core/errors.js";

type Entry = { digest: string; result: Promise<string>; finished?: number };

/** Shared by all requests in one process. Successful retries survive for up to 24h, not a restart. */
export class IdempotencyLedger {
  private readonly seen = new Map<string, Entry>();

  constructor(
    private readonly ttlMs: number = 24 * 60 * 60 * 1000,
    private readonly maxEntries: number = 5000,
  ) {}

  async run(op: string, key: string | undefined, payload: unknown, apply: () => Promise<string>): Promise<string> {
    if (!key) return apply();
    const id = op + ":" + key;
    const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const previous = this.seen.get(id);
    if (previous && (previous.finished === undefined || Date.now() - previous.finished <= this.ttlMs)) {
      if (previous.digest !== digest) {
        throw new CoreError("CONFLICT", "idempotency_key already used with different input");
      }
      return "(idempotent replay) " + await previous.result;
    }
    this.seen.delete(id);
    if (this.seen.size >= this.maxEntries) {
      const oldest = [...this.seen].find(([, entry]) => entry.finished !== undefined);
      if (!oldest) throw new CoreError("LOCK_TIMEOUT", "too many pending writes");
      this.seen.delete(oldest[0]);
    }
    // Reserve before the first await. Never evict in-flight writes or cache a failure.
    const entry: Entry = { digest, result: Promise.resolve().then(apply) };
    this.seen.set(id, entry);
    try {
      const summary = await entry.result;
      entry.finished = Date.now();
      return summary;
    } catch (err) {
      this.seen.delete(id);
      throw err;
    }
  }
}
