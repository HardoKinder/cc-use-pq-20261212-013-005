import { sortedSites, type Forum } from "../store/ledger.js";
import { scalar, symbol, MAX_TIME } from "../wire/contract.js";
import { compose, sessions } from "./minutes.js";
import { Replies } from "./answers.js";
import { Moderation } from "./permissions.js";

export function inspectQuestion(forum: Forum, room: string, id: string) {
  symbol(room);
  symbol(id);
  const session = sessions(forum, room)[0];
  const original = forum.get(room, "ask", id);
  if (!session || !original) return { found: false as const, reason: "room or question has no independently established identity" };
  const controllers = new Moderation(session.data, forum);
  const call = new Replies(session.data, forum);
  const replies = call.forQuestion(original.data);
  const ready = new Map(replies.map(row => [row.call, row]));
  const decisions = forum.records(room, "decision").filter(x => x.data.ask === id).map(({ data, sites }) => {
    const authority = controllers.accept(data.chair, data.time);
    const waiting = data.uses.flatMap(reference => {
      const actual = ready.get(reference);
      if (actual?.status === "complete" && actual.latestTime <= data.time) return [];
      return [reference];
    });
    return { id: data.id, at: data.time, chair: data.chair, outcome: data.result, authority: authority.allowed,
      reason: authority.allowed ? null : authority.cause, missing: waiting, cites: sortedSites([...sites, ...authority.citations]) };
  });
  const output = compose(forum, room, 400);
  const line = output.available ? output.visible.find(row => row.id === id) : undefined;
  return { found: true as const, room, question: original.data, citations: original.sites,
    minutes: line ?? null, decisions, replies };
}

export function chairPeriods(forum: Forum, room: string, start: number, end: number, limit: number) {
  symbol(room);
  scalar(start, 0, MAX_TIME - 1, "first observed second");
  scalar(end, start + 1, MAX_TIME, "last observed second");
  scalar(limit, 1, 200, "chair detail allowance");
  const event = sessions(forum, room)[0];
  if (!event) return { found: false as const, reason: "room unavailable" };
  const controller = new Moderation(event.data, forum);
  const spans = controller.periods(start, end);
  const observed = new Map<string, number>();
  let unknown = 0;
  for (const { from, until, verdict } of spans) {
    if (!verdict.allowed) unknown += until - from;
    else observed.set(verdict.who, (observed.get(verdict.who) ?? 0) + until - from);
  }
  return { found: true as const, room, start, end,
    occupied: [...observed].sort(([a], [b]) => a.localeCompare(b, "en")).map(([person, seconds]) => ({ person, seconds })),
    unknown, total: spans.length, spans: spans.slice(0, limit), omitted: Math.max(0, spans.length - limit) };
}

export function topicTotals(forum: Forum, topic: string, max: number) {
  scalar(max, 1, 200, "topic report allowance");
  symbol(topic);
  const summary = { happening: 0, complete: 0, held: 0, retracted: 0 };
  const considered = [];
  for (const room of forum.rooms()) {
    const review = compose(forum, room, 400);
    if (!review.available) continue;
    if (review.omitted) throw new RangeError("room detail exceeds topic report allowance");
    for (const row of review.visible) {
      if (row.topic !== topic) continue;
      summary.happening++;
      if (row.outcome === "included") summary.complete++;
      else if (row.outcome === "held") summary.held++;
      else summary.retracted++;
      if (considered.length < max) considered.push({ room, item: row.id, state: row.outcome, reason: row.reason, cites: row.provenance });
    }
  }
  return { topic, summary, considered, omitted: summary.happening - considered.length };
}

export function compareMinutes(first: Forum, second: Forum, room: string, limit: number) {
  scalar(limit, 1, 200, "minutes changes allowance");
  const left = compose(first, room, 400);
  const right = compose(second, room, 400);
  if (!left.available || !right.available) return { compared: false as const, before: left.available, after: right.available };
  if (left.omitted || right.omitted) throw new RangeError("room detail exceeds comparison allowance");
  const a = new Map(left.visible.map(item => [item.id, item]));
  const b = new Map(right.visible.map(item => [item.id, item]));
  const counts = { added: 0, removed: 0, changed: 0, agreed: 0 };
  const notices = [];
  for (const item of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const prior = a.get(item);
    const current = b.get(item);
    const status = !prior ? "added" : !current ? "removed"
      : prior.outcome !== current.outcome || prior.title !== current.title
        || JSON.stringify(prior.replies.map(x => x.text)) !== JSON.stringify(current.replies.map(x => x.text)) ? "changed" : "agreed";
    counts[status]++;
    if (status !== "agreed" && notices.length < limit) notices.push({ item, status, prior: prior ?? null, current: current ?? null });
  }
  return { compared: true as const, room, counts, notices, omission: counts.added + counts.removed + counts.changed - notices.length,
    published: [left.latest.included, right.latest.included] };
}
