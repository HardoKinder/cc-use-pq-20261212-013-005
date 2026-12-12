import { compose } from "../meeting/minutes.js";
import { sortedSites, type Forum } from "../store/ledger.js";
import { scalar, symbol } from "../wire/contract.js";
import type { Site } from "../wire/sequence.js";

function physicalBytes(items: Site[]) {
  const total = new Map<string, { from: number; until: number; blocks: number }[]>();
  for (const ref of sortedSites(items)) {
    const intervals = total.get(ref.feed) ?? [];
    const last = intervals.at(-1);
    if (last && last.until >= ref.start) {
      last.until = Math.max(last.until, ref.end);
      last.blocks++;
    } else {
      intervals.push({ from: ref.start, until: ref.end, blocks: 1 });
    }
    total.set(ref.feed, intervals);
  }
  return Array.from(total, ([feed, pieces]) => ({ feed, pieces,
    bytes: pieces.reduce((sum, row) => sum + row.until - row.from, 0) }));
}

export function programDigest(forum: Forum, amount: number) {
  scalar(amount, 1, 100, "forum program list size");
  const compiled = [];
  const data = { room: 0, ready: 0, partial: 0, questionCount: 0, included: 0, held: 0, retracted: 0, bytes: 0 };
  for (const room of forum.rooms()) {
    const rows = compose(forum, room, 400);
    if (!rows.available) continue;
    data.room++;
    data.included += rows.latest.included;
    data.held += rows.latest.held;
    data.retracted += rows.latest.retracted;
    data.questionCount += rows.coverage;
    const open = rows.visible.filter(row => row.outcome === "included");
    if (rows.latest.included !== open.length) throw new RangeError("forum room output exceeds program policy");
    if (rows.latest.included && !rows.latest.held) data.ready++;
    if (rows.latest.held) data.partial++;
    const proof = physicalBytes(open.length ? [...rows.proof, ...open.flatMap(item => item.provenance)] : []);
    const actual = proof.reduce((n, x) => n + x.bytes, 0);
    data.bytes += actual;
    if (compiled.length < amount) compiled.push({ room, title: rows.session.label,
      included: rows.latest.included, held: rows.latest.held, retracted: rows.latest.retracted, actual, proof });
  }
  return { data, compiled, omitted: data.room - compiled.length };
}

export function topicsInRoom(forum: Forum, room: string, maximum: number) {
  symbol(room);
  scalar(maximum, 1, 200, "topic listing limit");
  const result = compose(forum, room, 400);
  if (!result.available || result.omitted) return { available: false as const, cause: "room cannot be exported in full" };
  const indexed = new Map<string, { open: number; waiting: number; revoked: number; ids: string[]; proof: Site[] }>();
  for (const row of result.visible) {
    const bucket = indexed.get(row.topic) ?? { open: 0, waiting: 0, revoked: 0, ids: [], proof: [] };
    if (row.outcome === "included") {
      bucket.open++;
      bucket.ids.push(row.id);
      bucket.proof.push(...row.provenance);
    } else if (row.outcome === "held") bucket.waiting++;
    else bucket.revoked++;
    indexed.set(row.topic, bucket);
  }
  const chosen = [...indexed].sort(([a], [b]) => a.localeCompare(b, "en")).slice(0, maximum);
  return { available: true as const, room, topics: chosen.map(([topic, values]) => ({
    topic, included: values.open, held: values.waiting, retracted: values.revoked,
    admitted: values.ids, sources: physicalBytes(values.proof),
  })), omitted: indexed.size - chosen.length };
}

export function publishedBefore(forum: Forum, room: string, target: number, max: number) {
  symbol(room);
  scalar(max, 1, 200, "minute interval result cap");
  const selected = compose(forum, room, 400);
  if (!selected.available || selected.omitted) return { ready: false as const, reason: "room overview is unavailable" };
  const accepted = selected.visible.filter(row => {
    if (row.outcome !== "included" || !row.decision) return false;
    const source = forum.get(room, "decision", row.decision);
    return source !== undefined && source.data.time <= target;
  });
  const limited = accepted.slice(0, max);
  const spans = physicalBytes(limited.flatMap(row => row.provenance));
  return { ready: true as const, room, target, matched: accepted.length, items: limited.map(row => ({
    id: row.id, topic: row.topic, decision: row.decision, used: row.replies.map(reply => reply.call), proof: row.provenance,
  })), transported: spans.reduce((sum, item) => sum + item.bytes, 0), omitted: accepted.length - limited.length };
}
