import { compose } from "../meeting/minutes.js";
import { sortedSites, type Forum } from "../store/ledger.js";
import { exact, scalar, symbol, MAX_TIME } from "../wire/contract.js";
import { FRAME_LIMIT, INPUT_LIMIT, digest, type Site } from "../wire/sequence.js";
import type { ViewSource } from "../store/disk.js";

type MeetingReceipt = {
  schema: "FORUM-MINUTES-1";
  room: string;
  cutoff: number;
  questionIds: string[];
  rendered: string;
  cites: Site[];
};
export type Pass = MeetingReceipt & { hash: string };
const MAX_CITATIONS = 3000;
const MAX_BYTES = 3 * 1024 * 1024;

function checksum(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new RangeError("invalid source digest");
  return value;
}

function sites(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CITATIONS) throw new RangeError("wrong number of cited ranges");
  let total = 0;
  const citations = value.map(item => {
    const row = exact(item, ["feed", "start", "end", "digest"]);
    const start = scalar(row.start, 0, INPUT_LIMIT - 1, "citation start");
    const end = scalar(row.end, start + 1, Math.min(start + FRAME_LIMIT, INPUT_LIMIT), "citation end");
    total += end - start;
    return { feed: symbol(row.feed), start, end, digest: checksum(row.digest) };
  });
  const order = sortedSites(citations);
  if (total > MAX_BYTES || order.length !== citations.length || order.some((item, index) => item !== citations[index])) {
    throw new RangeError("proof exceeds allowance or is not canonical");
  }
  return citations;
}

export function receipt(raw: unknown): Pass {
  const row = exact(raw, ["schema", "room", "cutoff", "questionIds", "rendered", "cites", "hash"]);
  if (row.schema !== "FORUM-MINUTES-1") throw new RangeError("unsupported minutes receipt");
  if (!Array.isArray(row.questionIds) || !row.questionIds.length || row.questionIds.length > 400) {
    throw new RangeError("minutes receipt contains an invalid number of items");
  }
  const questionIds = row.questionIds.map(symbol);
  if (new Set(questionIds).size !== questionIds.length) throw new RangeError("minutes receipt repeats a question");
  const body: MeetingReceipt = { schema: row.schema, room: symbol(row.room), cutoff: scalar(row.cutoff, 0, MAX_TIME, "minutes cutoff"),
    questionIds, rendered: checksum(row.rendered), cites: sites(row.cites) };
  const hash = checksum(row.hash);
  if (digest(JSON.stringify(body)) !== hash) throw new RangeError("minutes receipt content differs");
  return { ...body, hash };
}

export function draft(forum: Forum, room: string, cutoff: number) {
  const review = compose(forum, room, 400);
  scalar(cutoff, 0, MAX_TIME, "minutes observation");
  if (!review.available) return { exported: false as const, reason: review.message };
  if (review.omitted) return { exported: false as const, reason: "room exceeds the export item allowance" };
  const gathered = review.visible.filter(row => row.outcome === "included");
  if (!gathered.length) return { exported: false as const, reason: "no authorized question and response" };
  const cites = sortedSites([...review.proof, ...gathered.flatMap(item => item.provenance)]);
  if (cites.length > MAX_CITATIONS || cites.reduce((sum, row) => sum + row.end - row.start, 0) > MAX_BYTES) {
    return { exported: false as const, reason: "references exceed the export byte allowance" };
  }
  const body = gathered.map(row => ({ id: row.id, title: row.title, topic: row.topic, attendee: row.author,
    answers: row.replies.map(reply => ({ tool: reply.tool, text: reply.text })) }));
  const data: MeetingReceipt = { schema: "FORUM-MINUTES-1", room, cutoff, questionIds: body.map(row => row.id),
    rendered: digest(JSON.stringify(body)), cites };
  return { exported: true as const, file: { ...data, hash: digest(JSON.stringify(data)) }, body };
}

export async function replay(input: unknown, get: (at: number) => Forum, read: ViewSource) {
  let expected;
  try {
    expected = receipt(input);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false as const, reason: error.message };
  }
  for (const place of expected.cites) {
    const actual = await read(place);
    if (!actual || digest(actual) !== place.digest) return { ok: false as const, reason: "could not recover physical evidence", site: place };
  }
  const current = draft(get(expected.cutoff), expected.room, expected.cutoff);
  if (!current.exported || current.file.hash !== expected.hash) {
    return { ok: false as const, reason: "forum minutes changed when replayed at the recorded time" };
  }
  return { ok: true as const, room: expected.room, count: expected.questionIds.length, rendered: expected.rendered };
}
