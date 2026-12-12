import { sortedSites, type Forum, type Observed } from "../store/ledger.js";
import type { Ask, Decision, Session } from "../wire/contract.js";
import { scalar, symbol } from "../wire/contract.js";
import { Moderation } from "./permissions.js";
import { Replies } from "./answers.js";
import type { Site } from "../wire/sequence.js";

type Answer = ReturnType<Replies["forQuestion"]>[number];
type Public = {
  id: string;
  topic: string;
  title: string;
  author: string;
  outcome: "included" | "held" | "retracted";
  reason: string | null;
  decision: string | null;
  replies: Answer[];
  provenance: Site[];
};

function select(rows: Observed<Decision>[], ask: Ask, replies: Answer[], gate: Moderation) {
  const result = [];
  const usable = new Map(replies.map(row => [row.call, row]));
  for (const decision of rows) {
    const { data } = decision;
    const authorization = gate.accept(data.chair, data.time);
    if (!authorization.allowed || data.time < ask.time) continue;
    const chosen = data.uses.map(id => usable.get(id));
    const missing = chosen.some(row => row?.status !== "complete" || row.latestTime > data.time);
    result.push({ ...decision, valid: !missing, required: chosen.filter((row): row is Answer => Boolean(row)),
      sites: sortedSites([...decision.sites, ...authorization.citations]) });
  }
  return result;
}

export function sessions(forum: Forum, location: string) {
  return forum.records(location, "session").filter(({ data }) => data.id === location);
}

export function compose(forum: Forum, room: string, limit = 200) {
  symbol(room);
  scalar(limit, 1, 400, "minutes line limit");
  const found = sessions(forum, room)[0];
  if (!found) return { available: false as const, room, message: "no authenticated register for the room" };
  const session = found.data;
  const authorities = new Moderation(session, forum);
  const responses = new Replies(session, forum);
  const moderation = new Map<string, Observed<Decision>[]>();
  for (const row of forum.records(room, "decision")) {
    const values = moderation.get(row.data.ask) ?? [];
    values.push(row);
    moderation.set(row.data.ask, values);
  }
  const visible: Public[] = [];
  const latest = { included: 0, held: 0, retracted: 0 };
  for (const { data, sites } of forum.records(room, "ask")) {
    const replies = responses.forQuestion(data);
    const decisions = select(moderation.get(data.id) ?? [], data, replies, authorities);
    const chosen = decisions.at(-1);
    const tied = chosen ? decisions.filter(row => row.data.time === chosen.data.time) : [];
    const evidence = sortedSites([...sites, ...tied.flatMap(row => row.sites),
      ...(chosen?.required.flatMap(row => row.evidence) ?? [])]);
    const contradictory = tied.some(row => row.data.result !== chosen?.data.result
      || JSON.stringify(row.data.uses.toSorted()) !== JSON.stringify(chosen.data.uses.toSorted()));
    const outside = data.time < session.starts || data.time >= session.ends;
    let outcome: Public["outcome"] = "held";
    let reason: string | null = null;
    if (outside) reason = "question was filed outside the session";
    else if (!chosen) reason = "no applicable editorial decision";
    else if (contradictory) reason = "competing decisions exist at the same time";
    else if (chosen.data.result === "retract") outcome = "retracted";
    else if (!chosen.valid) reason = "the chosen response evidence had not finished";
    else outcome = "included";
    latest[outcome]++;
    if (visible.length < limit) visible.push({ id: data.id, title: data.words, topic: data.topic, author: data.attendee,
      outcome, reason, decision: chosen?.data.id ?? null, replies: chosen?.required ?? [], provenance: evidence });
  }
  const coverage = latest.included + latest.held + latest.retracted;
  return { available: true as const, session, proof: found.sites, room, latest, visible, coverage, omitted: coverage - visible.length };
}

export function activity(forum: Forum, session: Session, user: string, lower: number, upper: number, maximum: number) {
  symbol(user);
  scalar(maximum, 1, 200, "activity listing allowance");
  const counters = { questions: 0, invoked: 0, chaired: 0, ignored: 0 };
  const record = [];
  const gate = new Moderation(session, forum);
  for (const row of forum.records(session.room, "ask")) {
    if (row.data.attendee !== user || row.data.time < lower || row.data.time >= upper) continue;
    counters.questions++;
    if (record.length < maximum) record.push({ id: row.data.id, type: row.data.type, time: row.data.time, evidence: row.sites });
  }
  for (const row of forum.records(session.room, "call")) {
    if (row.data.user !== user || row.data.time < lower || row.data.time >= upper) continue;
    counters.invoked++;
    if (record.length < maximum) record.push({ id: row.data.id, type: row.data.type, time: row.data.time, evidence: row.sites });
  }
  for (const row of forum.records(session.room, "decision")) {
    if (row.data.chair !== user || row.data.time < lower || row.data.time >= upper) continue;
    const decision = gate.accept(user, row.data.time);
    if (decision.allowed) counters.chaired++;
    else counters.ignored++;
    if (record.length < maximum) record.push({ id: row.data.id, type: row.data.type, time: row.data.time,
      evidence: sortedSites([...row.sites, ...decision.citations]) });
  }
  const total = Object.values(counters).reduce((n, x) => n + x, 0);
  record.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id, "en"));
  return { room: session.room, user, lower, upper, counters, record, omitted: total - record.length };
}
