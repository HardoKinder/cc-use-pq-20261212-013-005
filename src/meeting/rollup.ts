import { sortedSites, type Forum } from "../store/ledger.js";
import { scalar, symbol, MAX_TIME } from "../wire/contract.js";
import { Moderation } from "./permissions.js";
import { compose, sessions } from "./minutes.js";
import type { Site } from "../wire/sequence.js";

export function decisionClock(forum: Forum, room: string, from: number, until: number, limit: number) {
  symbol(room);
  scalar(from, 0, MAX_TIME - 1, "clock start");
  scalar(until, from + 1, MAX_TIME, "clock end");
  scalar(limit, 1, 200, "clock event cap");
  const event = sessions(forum, room)[0];
  if (!event) return { ready: false as const, reason: "room register absent" };
  const chair = new Moderation(event.data, forum);
  const clips = new Map<string, { from: number; until: number; confirmed: number; rejected: number; cites: Site[] }>();
  const raw = [];
  let count = 0;
  for (const item of forum.records(room, "decision")) {
    const record = item.data;
    if (record.time < from || record.time >= until) continue;
    const right = chair.accept(record.chair, record.time);
    const key = record.chair;
    const bin = clips.get(key) ?? { from: record.time, until: record.time, confirmed: 0, rejected: 0, cites: [] };
    bin.until = record.time;
    bin.confirmed += Number(right.allowed);
    bin.rejected += Number(!right.allowed);
    bin.cites.push(...item.sites, ...right.citations);
    clips.set(key, bin);
    if (raw.length < limit) raw.push({ id: record.id, question: record.ask, when: record.time,
      chair: record.chair, decision: record.result, visible: right.allowed, evidence: sortedSites([...item.sites, ...right.citations]) });
    count++;
  }
  return { ready: true as const, room, from, until, raw, omitted: count - raw.length, total: count,
    chairs: [...clips].sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([id, item]) => ({ id, ...item, evidence: sortedSites(item.cites) })) };
}

export function forumSchedule(forum: Forum, from: number, until: number, limit: number) {
  scalar(from, 0, MAX_TIME - 1, "calendar start");
  scalar(until, from + 1, MAX_TIME, "calendar end");
  scalar(limit, 1, 200, "calendar view limit");
  const slots = [];
  const times = new Map<number, number>();
  for (const room of forum.rooms()) {
    const event = sessions(forum, room)[0];
    if (!event || event.data.starts >= until || event.data.ends <= from) continue;
    const start = Math.max(event.data.starts, from);
    const stop = Math.min(event.data.ends, until);
    times.set(start, (times.get(start) ?? 0) + 1);
    times.set(stop, (times.get(stop) ?? 0) - 1);
    const current = compose(forum, room, 400);
    slots.push({ room, title: event.data.label, start, stop, host: event.data.presenter,
      included: current.available ? current.latest.included : 0, evidence: event.sites });
  }
  const order = [...times].sort(([a], [b]) => a - b);
  let peak = 0, hours = 0, concurrently = 0;
  for (let i = 0; i + 1 < order.length; i++) {
    const [start, change] = order[i];
    concurrently += change;
    peak = Math.max(peak, concurrently);
    if (concurrently >= 2) hours += order[i + 1][0] - start;
  }
  slots.sort((a, b) => a.start - b.start || a.stop - b.stop || a.room.localeCompare(b.room, "en"));
  return { from, until, peakRooms: peak, sharedSeconds: hours, slots: slots.slice(0, limit),
    omitted: Math.max(0, slots.length - limit) };
}

export function questionAcrossRooms(forum: Forum, attendee: string, tag: string, limit: number) {
  symbol(attendee);
  symbol(tag);
  scalar(limit, 1, 200, "question list limit");
  const count = { confirmed: 0, held: 0, retracted: 0, unregistered: 0 };
  const groups = [];
  let active = 0;
  for (const room of forum.rooms()) {
    const related = forum.records(room, "ask").filter(row => row.data.attendee === attendee && row.data.topic === tag);
    if (!related.length) continue;
    const plan = compose(forum, room, 400);
    if (plan.available && plan.omitted) throw new RangeError("room has too many records for an attendee comparison");
    const indexed = new Map(plan.available ? plan.visible.map(x => [x.id, x]) : []);
    for (const row of related) {
      const position = indexed.get(row.data.id);
      active++;
      if (!position) count.unregistered++;
      else if (position.outcome === "included") count.confirmed++;
      else count[position.outcome]++;
      if (groups.length < limit) groups.push({ room, question: row.data.id, when: row.data.time,
        state: position?.outcome ?? "unregistered", refs: sortedSites([...row.sites, ...(position?.provenance ?? [])]) });
    }
  }
  return { attendee, tag, count, questions: active, groups, omitted: active - groups.length };
}
