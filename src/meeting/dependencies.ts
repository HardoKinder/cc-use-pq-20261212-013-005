import { sortedSites, type Forum } from "../store/ledger.js";
import { scalar, symbol } from "../wire/contract.js";
import { compose, sessions } from "./minutes.js";
import { Moderation } from "./permissions.js";
import { Replies } from "./answers.js";
import type { Site } from "../wire/sequence.js";

export function reconcile(forum: Forum, room: string, limit: number) {
  symbol(room);
  scalar(limit, 1, 200, "link diagnosis limit");
  const counts = { orphanCall: 0, orphanPage: 0, unattributedDecision: 0, mismatchedDecision: 0, pageOutside: 0 };
  const details: { category: keyof typeof counts; record: string; cause: string; cites: Site[] }[] = [];
  const notices = (category: keyof typeof counts, record: string, cause: string, cites: Site[]) => {
    counts[category]++;
    if (details.length < limit) details.push({ category, record, cause, cites });
  };
  for (const item of forum.records(room, "call")) {
    if (!forum.get(room, "ask", item.data.ask)) {
      notices("orphanCall", item.data.id, "question not present in this room", item.sites);
    }
  }
  for (const item of forum.records(room, "page")) {
    const call = forum.get(room, "call", item.data.call);
    if (!call) notices("orphanPage", item.data.id, "call not present in room", item.sites);
    else if (item.data.index > call.data.partCount || item.data.time < call.data.time) {
      notices("pageOutside", item.data.id, "page contradicts call range or time", sortedSites([...item.sites, ...call.sites]));
    }
  }
  for (const item of forum.records(room, "decision")) {
    if (!forum.get(room, "ask", item.data.ask)) {
      notices("unattributedDecision", item.data.id, "decision cites an unknown question", item.sites);
    }
    for (const use of item.data.uses) {
      const call = forum.get(room, "call", use);
      if (call?.data.ask !== item.data.ask) {
        notices("mismatchedDecision", item.data.id, "reference not linked to this question: " + use,
          sortedSites([...item.sites, ...(call?.sites ?? [])]));
      }
    }
  }
  return { room, counts, details, omitted: Object.values(counts).reduce((sum, x) => sum + x, 0) - details.length };
}

export function subscription(forum: Forum, room: string, attendee: string, max: number) {
  symbol(room);
  symbol(attendee);
  scalar(max, 1, 200, "subscription report limit");
  const docket = compose(forum, room, 400);
  if (!docket.available || docket.omitted) return { found: false as const, reason: "room list cannot be viewed completely" };
  const board = new Map(docket.visible.filter(row => row.author === attendee).map(row => [row.id, row]));
  const items = [];
  const totals = { questions: 0, displayed: 0, unresolved: 0, retracted: 0, completedReplies: 0, bytes: 0 };
  const answers = new Replies(docket.session, forum);
  for (const { data, sites } of forum.records(room, "ask")) {
    if (data.attendee !== attendee) continue;
    const outcome = board.get(data.id)!;
    const result = answers.forQuestion(data);
    totals.questions++;
    totals.displayed += Number(outcome.outcome === "included");
    totals.unresolved += Number(outcome.outcome === "held");
    totals.retracted += Number(outcome.outcome === "retracted");
    const complete = result.filter(row => row.status === "complete");
    totals.completedReplies += complete.length;
    totals.bytes += complete.reduce((sum, row) => sum + row.bytes, 0);
    if (items.length < max) items.push({ question: data.id, outcome: outcome.outcome, cause: outcome.reason,
      responses: result.map(row => ({ call: row.call, status: row.status, missing: row.missing.length })),
      sites: sortedSites([...sites, ...outcome.provenance]) });
  }
  return { found: true as const, attendee, room, totals, items, omitted: totals.questions - items.length };
}

export function moderatorReview(forum: Forum, room: string, start: number, stop: number, maximum: number) {
  symbol(room);
  scalar(maximum, 1, 200, "moderator review limit");
  const target = sessions(forum, room)[0];
  if (!target) return { found: false as const, reason: "room not confirmed" };
  const oversee = new Moderation(target.data, forum);
  const provider = new Replies(target.data, forum);
  const cited = new Map<string, ReturnType<Replies["forQuestion"]>>();
  const rows = [];
  const counts = { known: 0, outside: 0, authorized: 0, evidenceReady: 0, denial: 0 };
  for (const { data, sites } of forum.records(room, "decision")) {
    if (data.time < start || data.time >= stop) continue;
    counts.known++;
    const review = oversee.accept(data.chair, data.time);
    if (review.allowed) counts.authorized++;
    else counts.denial++;
    const ask = forum.get(room, "ask", data.ask);
    if (!ask || ask.data.time > data.time) counts.outside++;
    let available = cited.get(data.ask);
    if (!available) {
      available = ask ? provider.forQuestion(ask.data) : [];
      cited.set(data.ask, available);
    }
    const calls = new Map(available.map(item => [item.call, item]));
    const required = data.uses.map(id => calls.get(id));
    const complete = Boolean(ask && required.every(item => item?.status === "complete" && item.latestTime <= data.time));
    if (complete) counts.evidenceReady++;
    if (rows.length < maximum) {
      rows.push({ decision: data.id, chair: data.chair, when: data.time, authority: review.allowed, supported: complete,
        action: data.result, cites: sortedSites([...sites, ...review.citations, ...required.flatMap(row => row?.evidence ?? [])]) });
    }
  }
  return { found: true as const, room, start, stop, counts, rows, omitted: counts.known - rows.length };
}
