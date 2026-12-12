import { constants, createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { entry, exact, scalar, symbol } from "../wire/contract.js";
import { digest, INPUT_LIMIT, Sequence, type Site } from "../wire/sequence.js";
import { History } from "./ledger.js";

type Found = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
type Registered = { file: string; observed: Found };
const ALL_FEEDS = 30 * 1024 * 1024;

function absolute(text: unknown) {
  if (typeof text !== "string" || !text || Buffer.byteLength(text) > 2048 || text.includes("\0")) throw new RangeError("bad forum file path");
  return resolve(text);
}

function equal(a: Found, b: Found) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function prepare(manifest: unknown) {
  if (!Array.isArray(manifest) || !manifest.length || manifest.length > 30) throw new RangeError("wrong number of forum feeds");
  const chosen = new Map<string, Registered>();
  const found = new Set<string>();
  let total = 0;
  for (const row of manifest) {
    const item = exact(row, ["feed", "file"]);
    const name = symbol(item.feed);
    const file = absolute(item.file);
    const observed = await stat(file, { bigint: true });
    const physical = `${observed.dev}/${observed.ino}`;
    if (chosen.has(name) || found.has(physical)) throw new RangeError("repeated physical input");
    if (!observed.isFile() || observed.size > BigInt(INPUT_LIMIT)) throw new RangeError("not a bounded forum feed");
    total += Number(observed.size);
    if (total > ALL_FEEDS) throw new RangeError("combined feed byte limit exceeded");
    found.add(physical);
    chosen.set(name, { file, observed });
  }
  return chosen;
}

async function watched<R>(selected: Registered, action: (handle: Awaited<ReturnType<typeof open>>) => Promise<R>) {
  const handle = await open(selected.file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!equal(selected.observed, before)) throw new RangeError("forum source changed since acquisition");
    const result = await action(handle);
    if (!equal(before, await handle.stat({ bigint: true }))) throw new RangeError("forum source changed during acquisition");
    return result;
  } finally {
    await handle.close();
  }
}

export async function jsonInput(filename: string, cap = 1024 * 1024) {
  const file = absolute(filename);
  const observed = await stat(file, { bigint: true });
  if (!observed.isFile() || observed.size > BigInt(cap)) throw new RangeError("document outside its limits");
  return watched({ file, observed }, async handle => {
    const bytes = Buffer.alloc(Number(observed.size));
    let at = 0;
    while (at < bytes.length) {
      const partial = await handle.read(bytes, at, bytes.length - at, at);
      if (!partial.bytesRead) throw new RangeError("document shortened during acquisition");
      at += partial.bytesRead;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text) as unknown;
  });
}

export type ViewSource = (place: Site) => Promise<Buffer | null>;

export async function openFeeds(manifest: unknown, block: number) {
  scalar(block, 1, 65_536, "read block");
  const available = await prepare(manifest);
  const ledger = new History();
  for (const [feed, item] of available) {
    const identity = new Sequence(feed, entry);
    await watched(item, async handle => {
      const stream = createReadStream(item.file, { fd: handle.fd, autoClose: false, highWaterMark: block });
      for await (const piece of stream) ledger.add(identity.feedData(piece));
      ledger.add(identity.finish());
    });
  }
  const read: ViewSource = async place => {
    const origin = available.get(place.feed);
    if (!origin || !Number.isSafeInteger(place.start) || !Number.isSafeInteger(place.end) || place.start < 0 ||
      place.start >= place.end || BigInt(place.end) > origin.observed.size) return null;
    return watched(origin, async handle => {
      const bytes = Buffer.alloc(place.end - place.start);
      let position = 0;
      while (position < bytes.length) {
        const result = await handle.read(bytes, position, bytes.length - position, place.start + position);
        if (!result.bytesRead) return null;
        position += result.bytesRead;
      }
      return digest(bytes) === place.digest ? bytes : null;
    });
  };
  return { ledger, read };
}
