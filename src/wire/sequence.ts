import { createHash } from "node:crypto";

export const FRAME_LIMIT = 48 * 1024;
export const INPUT_LIMIT = 10 * 1024 * 1024;
const marker = 0x1e;
const newline = 0x0a;

export type Site = { feed: string; start: number; end: number; digest: string };
export type Packet<T> = { site: Site; state: "parsed"; data: T } | { site: Site; state: "unreadable"; cause: string };

export function digest(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex");
}

export class Sequence<T> {
  private readonly storage = new Uint8Array(FRAME_LIMIT);
  private readonly utf = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private received = 0;
  private start = 0;
  private used = 0;
  private marked = false;
  private ended = false;
  private checksum = createHash("sha256");
  constructor(readonly feed: string, private readonly parse: (row: unknown) => T) {}

  private reset(marked: boolean) {
    this.used = 0;
    this.start = this.received;
    this.marked = marked;
    this.checksum = createHash("sha256");
  }

  private flush(why: string | null): Packet<T> | null {
    if (!this.used) return null;
    const site = { feed: this.feed, start: this.start, end: this.received, digest: this.checksum.digest("hex") };
    if (this.used > FRAME_LIMIT) return { site, state: "unreadable", cause: "frame byte limit exceeded" };
    if (why) return { site, state: "unreadable", cause: why };
    try {
      const value: unknown = JSON.parse(this.utf.decode(this.storage.subarray(1, this.used - 1)));
      return { site, state: "parsed", data: this.parse(value) };
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError || error instanceof SyntaxError)) throw error;
      return { site, state: "unreadable", cause: error.message };
    }
  }

  private append(bytes: Uint8Array) {
    if (!bytes.length) return;
    const capacity = Math.max(0, this.storage.length - this.used);
    this.storage.set(bytes.subarray(0, capacity), Math.min(this.used, this.storage.length));
    this.used += bytes.length;
    this.received += bytes.length;
    this.checksum.update(bytes);
  }

  feedData(bytes: Uint8Array) {
    if (this.ended) throw new RangeError("cannot append to completed feed");
    if (this.received + bytes.length > INPUT_LIMIT) throw new RangeError("feed byte limit exceeded");
    const output: Packet<T>[] = [];
    let from = 0;
    for (let index = 0; index < bytes.length; index++) {
      if (bytes[index] === marker) {
        this.append(bytes.subarray(from, index));
        const piece = this.flush(this.marked ? "frame interrupted before end marker" : "bytes before frame marker");
        if (piece) output.push(piece);
        this.reset(true);
        from = index;
      } else if (bytes[index] === newline && this.marked) {
        this.append(bytes.subarray(from, index + 1));
        const piece = this.flush(null);
        if (piece) output.push(piece);
        this.reset(false);
        from = index + 1;
      }
    }
    this.append(bytes.subarray(from));
    return output;
  }

  finish() {
    if (this.ended) return [];
    this.ended = true;
    const found = this.flush(this.marked ? "feed ended before frame terminator" : "bytes outside frame markers");
    return found ? [found] : [];
  }
}

export function sequence(records: unknown[]) {
  return Buffer.from(records.map(item => "\x1e" + JSON.stringify(item) + "\n").join(""));
}
