import assert from "node:assert/strict";
import { test } from "node:test";
import { agenda, files, fromBuffers } from "../examples/forum.js";
import { sequence } from "../src/wire/sequence.js";
import { activity, compose } from "../src/meeting/minutes.js";
import { chairPeriods, compareMinutes, inspectQuestion, topicTotals } from "../src/meeting/audit.js";
import { moderatorReview, reconcile, subscription } from "../src/meeting/dependencies.js";
import { decisionClock, forumSchedule, questionAcrossRooms } from "../src/meeting/rollup.js";
import { compareCall, incompleteCalls, toolDigest, uncitedResponses } from "../src/meeting/queue.js";
import { Moderation } from "../src/meeting/permissions.js";
import { programDigest, publishedBefore, topicsInRoom } from "../src/publication/audience.js";

const data = agenda();
const room = data.session.room;
function checkpoint(added: unknown[] = [], at = 650) {
  return fromBuffers({ ...files(), ADDED: sequence(added) }, 19).history.current(at);
}
function decision(extra: unknown[] = [], at = 650) {
  const shown = compose(checkpoint(extra, at), room);
  assert.ok(shown.available);
  return shown;
}

test("independent late pages close only the right declared tool result", () => {
  const result = decision();
  assert.deepEqual(result.latest, { included: 1, held: 0, retracted: 0 });
  const selected = result.visible[0];
  assert.equal(selected.author, "GUEST");
  const answer = selected.replies[0];
  assert.equal(answer.text, data.first.text + data.second.text);
  assert.equal(answer.latestTime, data.second.time);
  assert.equal(answer.bytes, data.call.length);
  assert.deepEqual(answer.missing, []);
  assert.deepEqual(answer.disputed, []);
  assert.deepEqual(answer.evidence.map(x => x.feed), ["TOOLS", "TOOLS", "TOOLS"]);
});

test("a completed page whose time follows approval cannot retroactively qualify", () => {
  const changed = { ...data.second, generation: 2, time: 630 };
  const result = decision([changed]);
  assert.equal(result.visible[0].outcome, "held");
  assert.equal(result.visible[0].reason, "the chosen response evidence had not finished");
  const chosen = inspectQuestion(checkpoint([changed]), room, data.ask.id);
  assert.ok(chosen.found);
  assert.deepEqual(chosen.decisions[0].missing, [data.call.id]);
  assert.equal(chosen.replies[0].status, "complete");
  assert.equal(chosen.replies[0].latestTime, 630);
});

test("same-index dispute and invalid ownership are separately reported", () => {
  const q = { ...data.second, id: "ALTERNATE", time: 410, text: "异议" };
  const { history } = fromBuffers({ ...files({ call: { ...data.call, user: "OTHER" } }), FURTHER: sequence([q]) }, 15);
  const review = inspectQuestion(history.current(650), room, data.ask.id);
  assert.ok(review.found);
  const issue = review.replies[0];
  assert.deepEqual(issue.disputed, [2]);
  assert.deepEqual(issue.missing, []);
  assert.equal(issue.status, "held");
  assert.ok(issue.rejected.includes("call requester does not own this question"));
  assert.deepEqual(incompleteCalls(history.current(650), room, 3).list?.map(row => row.question), ["FIRST"]);
});

test("unknown and out-of-window references stay independently visible in diagnostics", () => {
  const during = { ...data.first, id: "OUT", index: 7, time: 375 };
  const unattached = { ...data.first, id: "ORPHAN", call: "MISSING" };
  const wrong = { ...data.call, id: "WRONG", ask: "UNKNOWN" };
  const record = { ...data.decision, id: "BAD", uses: ["WRONG"] };
  const view = checkpoint([during, unattached, wrong, record]);
  const diagnosis = reconcile(view, room, 2);
  assert.deepEqual(diagnosis.counts, { orphanCall: 1, orphanPage: 1, unattributedDecision: 0, mismatchedDecision: 1, pageOutside: 1 });
  assert.equal(diagnosis.omitted, 2);
  assert.equal(diagnosis.details[0].record, "WRONG");
  assert.equal(diagnosis.details[1].record, "OUT");
});

test("moderator identity applies at the actual decision time", () => {
  const view = checkpoint();
  const gate = new Moderation(data.session, view);
  assert.deepEqual(gate.holder(99), { allowed: false, cause: "outside scheduled session", citations: [] });
  assert.deepEqual(gate.holder(459), { allowed: true, who: "PRESENTER", citations: [] });
  assert.equal(gate.holder(460).allowed, true);
  assert.equal(gate.accept("PRESENTER", 650).allowed, false);
  assert.deepEqual(gate.holder(880), { allowed: true, who: "PRESENTER", citations: [] });
  const report = chairPeriods(view, room, 90, 900, 2);
  assert.ok(report.found);
  assert.equal(report.unknown, 10);
  assert.deepEqual(report.occupied, [{ person: "MODERATOR", seconds: 420 }, { person: "PRESENTER", seconds: 380 }]);
  assert.ok(report.omitted >= 2);
});

test("a same-time conflicting host assignment makes the meeting item temporarily unavailable", () => {
  const candidate = { ...data.chair, id: "RIVAL", actual: "ANOTHER" };
  const view = checkpoint([candidate]);
  const gate = new Moderation(data.session, view);
  const value = gate.holder(620);
  assert.equal(value.allowed, false);
  if (value.allowed) throw new Error("chair should be disputed");
  assert.equal(value.cause, "competing chair appointments");
  assert.equal(value.citations.length, 2);
  assert.equal(decision([candidate]).latest.held, 1);
  const out = moderatorReview(view, room, 500, 800, 3);
  assert.ok(out.found);
  assert.deepEqual(out.counts, { known: 1, outside: 0, authorized: 0, evidenceReady: 1, denial: 1 });
});

test("editorial decisions incorrectly attributed at the same time are skipped rather than replacing a valid entry", () => {
  const invalid = { ...data.decision, id: "INVALID", chair: "PRESENTER", time: 630, result: "retract" };
  const state = checkpoint([invalid]);
  assert.equal(decision([invalid]).visible[0].outcome, "included");
  const report = decisionClock(state, room, 600, 700, 2);
  assert.ok(report.ready);
  assert.deepEqual(report.raw.map(x => [x.id, x.visible]), [["APPROVED", true], ["INVALID", false]]);
  const track = activity(state, data.session, "PRESENTER", 101, 820, 10);
  assert.equal(track.counters.ignored, 1);
  assert.equal(track.counters.chaired, 0);
});

test("later qualifying retraction changes prospective minutes but leaves the old time readable", () => {
  const next = { ...data.decision, id: "RETIRE", time: 730, result: "retract", uses: [] };
  const first = checkpoint([next], 725);
  const later = checkpoint([next], 750);
  const report = compareMinutes(first, later, room, 7);
  assert.ok(report.compared);
  assert.deepEqual(report.published, [1, 0]);
  assert.deepEqual(report.counts, { added: 0, removed: 0, changed: 1, agreed: 0 });
  assert.equal(report.notices[0].current?.outcome, "retracted");
  const summary = topicTotals(later, data.ask.topic, 1);
  assert.equal(summary.summary.retracted, 1);
  const present = publishedBefore(first, room, 620, 1);
  assert.ok(present.ready);
  assert.equal(present.matched, 1);
  assert.equal(publishedBefore(first, room, 619, 1).matched, 0);
});

test("topic and attendee views do not confuse evidence belonging to sibling rooms", () => {
  const other = agenda("CLASSROOM");
  const view = checkpoint([other.session, other.ask]);
  const status = questionAcrossRooms(view, "GUEST", "ACCESS", 1);
  assert.equal(status.questions, 2);
  assert.equal(status.omitted, 1);
  assert.deepEqual(status.count, { confirmed: 1, held: 1, retracted: 0, unregistered: 0 });
  const topics = topicsInRoom(view, room, 10);
  assert.ok(topics.available);
  assert.deepEqual(topics.topics[0].admitted, ["FIRST"]);
  const viewer = subscription(view, room, "GUEST", 3);
  assert.ok(viewer.found);
  assert.deepEqual(viewer.totals, { questions: 1, displayed: 1, unresolved: 0, retracted: 0, completedReplies: 1, bytes: data.call.length });
});

test("parallel sessions use overlapping elapsed seconds once", () => {
  const other = agenda("CLASSROOM");
  const view = checkpoint([{ ...other.session, starts: 600, ends: 950 }, other.ask]);
  const event = forumSchedule(view, 500, 1000, 10);
  assert.equal(event.peakRooms, 2);
  assert.equal(event.sharedSeconds, 300);
  assert.deepEqual(event.slots.map(x => [x.room, x.start, x.stop]), [[room, 500, 900], ["CLASSROOM", 600, 950]]);
  const notices = programDigest(view, 1);
  assert.equal(notices.data.room, 2);
  assert.equal(notices.data.ready, 1);
  assert.equal(notices.data.partial, 1);
  assert.equal(notices.omitted, 1);
});

test("the same tool can complete two replies while only one is approved to be shown", () => {
  const call = { ...data.call, id: "ANOTHER" };
  const pages = [data.first, data.second].map(x => ({ ...x, id: x.id + "-ALT", call: call.id }));
  const view = checkpoint([call, ...pages]);
  const tool = toolDigest(view, room, data.call.tool, 10);
  assert.ok(tool.known);
  assert.deepEqual(tool.stats, { calls: 2, completed: 2, published: 1, unresolved: 0, bytes: data.call.length * 2 });
  const stale = uncitedResponses(view, room, 10);
  assert.ok(stale.available);
  assert.equal(stale.aggregate.adopted, 1);
  assert.equal(stale.aggregate.unreferenced, 1);
  assert.equal(stale.result[0].call, "ANOTHER");
  const compared = compareCall(view, room, data.call.id, call.id);
  assert.ok(compared.compared);
  assert.equal(compared.sharedText, true);
  assert.equal(compared.sharedTool, true);
  assert.notDeepEqual(compared.evidence[0], compared.evidence[1]);
});

test("the actual result length is byte-based for multibyte content", () => {
  const insufficient = { ...data.call, generation: 2, length: (data.first.text + data.second.text).length };
  const source = checkpoint([insufficient]);
  const result = inspectQuestion(source, room, data.ask.id);
  assert.ok(result.found);
  assert.equal(result.replies[0].bytes, data.call.length);
  assert.equal(result.replies[0].status, "held");
  assert.equal(result.replies[0].text, null);
  assert.deepEqual(result.replies[0].rejected, ["assembled length differs from call declaration"]);
  assert.equal(result.minutes?.outcome, "held");
});

test("one complete sequence does not allow publication when the authorized outcomes conflict", () => {
  const different = { ...data.decision, id: "DISAGREE", result: "retract", uses: [] };
  const out = decision([different]);
  assert.equal(out.latest.held, 1);
  assert.equal(out.visible[0].reason, "competing decisions exist at the same time");
  assert.ok(out.visible[0].provenance.some(row => row.feed === "RECORD"));
  assert.ok(out.visible[0].provenance.some(row => row.feed === "ADDED"));
});

test("invalid venue questions stay outside the current approved minutes even with an apparent authorization", () => {
  const off = { ...data.ask, generation: 2, time: 50 };
  const current = decision([off]);
  assert.equal(current.visible[0].outcome, "held");
  assert.equal(current.visible[0].reason, "question was filed outside the session");
  assert.equal(current.latest.included, 0);
  const totals = topicTotals(checkpoint([off]), data.ask.topic, 2);
  assert.equal(totals.summary.held, 1);
  assert.equal(totals.considered[0].reason, "question was filed outside the session");
});

test("bounded ticket inspection rejects invalid time bounds and absent rooms", () => {
  const empty = fromBuffers({}, 8).history.current(650);
  assert.deepEqual(incompleteCalls(empty, room, 3), { known: false, cause: "no established room" });
  assert.deepEqual(compareCall(empty, room, "ONE", "TWO"), { compared: false, reason: "call record or session missing" });
  assert.throws(() => forumSchedule(checkpoint(), 100, 100, 7), /calendar end/);
  assert.throws(() => decisionClock(checkpoint(), room, 800, 600, 2), /clock end/);
  assert.throws(() => chairPeriods(checkpoint(), room, 900, 700, 5), /last observed second/);
});
