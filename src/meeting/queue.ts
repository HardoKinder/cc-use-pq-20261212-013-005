import { sortedSites, type Forum } from "../store/ledger.js";
import { scalar, symbol } from "../wire/contract.js";
import { compose, sessions } from "./minutes.js";
import { Replies } from "./answers.js";
import type { Site } from "../wire/sequence.js";

export function incompleteCalls(forum: Forum, room: string, limit: number) {
  symbol(room);
  scalar(limit, 1, 200, "incomplete calls limit");
  const session = sessions(forum, room)[0];
  if (!session) return { known: false as const, cause: "no established room" };
  const read = new Replies(session.data, forum);
  let pages = 0;
  let total = 0;
  const list = [];
  for (const { data } of forum.records(room, "ask")) {
    for (const reply of read.forQuestion(data)) {
      if (reply.status === "complete") continue;
      total++;
      pages += reply.missing.length;
      if (list.length < limit) list.push({ question: data.id, reply });
    }
  }
  return { known: true as const, room, pages, total, list, omitted: total - list.length };
}

export function compareCall(forum: Forum, room: string, a: string, b: string) {
  symbol(room);
  symbol(a);
  symbol(b);
  const callA = forum.get(room, "call", a);
  const callB = forum.get(room, "call", b);
  const host = sessions(forum, room)[0];
  if (!callA || !callB || !host) return { compared: false as const, reason: "call record or session missing" };
  const questions = [forum.get(room, "ask", callA.data.ask), forum.get(room, "ask", callB.data.ask)];
  if (!questions[0] || !questions[1]) return { compared: false as const, reason: "question for one call lacks evidence" };
  const read = new Replies(host.data, forum);
  const left = read.forQuestion(questions[0].data).find(row => row.call === a)!;
  const right = read.forQuestion(questions[1].data).find(row => row.call === b)!;
  return { compared: true as const, room, questions: questions.map(item => item?.data.id),
    sharedText: left.status === "complete" && right.status === "complete" && left.text === right.text,
    sharedTool: left.tool === right.tool, status: [left.status, right.status], bytes: [left.bytes, right.bytes],
    missing: [left.missing, right.missing], disputed: [left.disputed, right.disputed],
    evidence: [left.evidence, right.evidence], through: [left.latestTime, right.latestTime] };
}

export function toolDigest(forum: Forum, room: string, tool: string, limit: number) {
  symbol(room);
  symbol(tool);
  scalar(limit, 1, 200, "tool analysis limit");
  const established = sessions(forum, room)[0];
  if (!established) return { known: false as const, reason: "unknown room" };
  const read = new Replies(established.data, forum);
  const publication = compose(forum, room, 400);
  if (!publication.available || publication.omitted) return { known: false as const, reason: "room too large for complete tool audit" };
  const publicEdits = new Map(publication.visible.map(row => [row.id, row]));
  const rows = [];
  const stats = { calls: 0, completed: 0, published: 0, unresolved: 0, bytes: 0 };
  const evidence: Site[] = [];
  for (const { data } of forum.records(room, "ask")) {
    for (const reply of read.forQuestion(data)) {
      if (reply.tool !== tool) continue;
      const approved = publicEdits.get(data.id);
      const shown = approved?.outcome === "included" && approved.replies.some(row => row.call === reply.call);
      stats.calls++;
      stats.completed += Number(reply.status === "complete");
      stats.unresolved += Number(reply.status !== "complete");
      stats.published += Number(shown);
      stats.bytes += reply.bytes;
      evidence.push(...reply.evidence);
      if (rows.length < limit) rows.push({ question: data.id, call: reply.call, observed: reply.status,
        published: shown, bytes: reply.bytes, cites: reply.evidence });
    }
  }
  return { known: true as const, room, tool, stats, evidence: sortedSites(evidence), rows, omitted: stats.calls - rows.length };
}

export function uncitedResponses(forum: Forum, room: string, limit: number) {
  symbol(room);
  scalar(limit, 1, 200, "uncited response limit");
  const bulletin = compose(forum, room, 400);
  if (!bulletin.available || bulletin.omitted) return { available: false as const, reason: "complete room view unavailable" };
  const known = new Map(bulletin.visible.map(row => [row.id, row]));
  const reader = new Replies(bulletin.session, forum);
  const result = [];
  const aggregate = { completed: 0, held: 0, adopted: 0, unreferenced: 0, unreferencedBytes: 0 };
  for (const { data } of forum.records(room, "ask")) {
    const choice = known.get(data.id);
    const appeared = new Set(choice?.outcome === "included" ? choice.replies.map(row => row.call) : []);
    for (const answer of reader.forQuestion(data)) {
      if (answer.status === "held") {
        aggregate.held++;
        continue;
      }
      aggregate.completed++;
      if (appeared.has(answer.call)) {
        aggregate.adopted++;
        continue;
      }
      aggregate.unreferenced++;
      aggregate.unreferencedBytes += answer.bytes;
      if (result.length < limit) result.push({ call: answer.call, question: data.id, tool: answer.tool, bytes: answer.bytes,
        editor: choice?.decision ?? null, referred: answer.evidence, publishedQuestion: choice?.outcome === "included" });
    }
  }
  return { available: true as const, room, aggregate, result, omitted: aggregate.unreferenced - result.length };
}
