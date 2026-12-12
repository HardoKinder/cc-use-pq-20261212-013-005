import assert from "node:assert/strict";
import { test } from "node:test";
import { agenda, files, fromBuffers } from "../examples/forum.js";
import { entry, exact, scalar, symbol } from "../src/wire/contract.js";
import { digest, FRAME_LIMIT, INPUT_LIMIT, Sequence, sequence } from "../src/wire/sequence.js";
import { feedWindow, roomInventory, showConflict } from "../src/store/inspect.js";
import { physicalLedger } from "../src/store/footprint.js";
import { sortedSites } from "../src/store/ledger.js";

function decode(raw: Buffer, stops: number[]) {
  const reader = new Sequence("MATERIAL", entry);
  const rows = [];
  let offset = 0;
  for (const stop of stops) {
    rows.push(...reader.feedData(raw.subarray(offset, stop)));
    offset = stop;
  }
  rows.push(...reader.feedData(raw.subarray(offset)), ...reader.finish());
  return rows;
}

test("individual splits cannot change event body, range or digest", () => {
  const a = agenda();
  const raw = sequence([a.session, a.ask, a.first, a.second]);
  const whole = decode(raw, []);
  for (let i = 0; i <= raw.length; i++) {
    assert.deepEqual(decode(raw, [i]), whole);
  }
  const utf = raw.indexOf(Buffer.from("🌐"));
  assert.ok(utf > 0);
  assert.deepEqual(decode(raw, [utf, utf + 1, utf + 2, utf + 3]), whole);
  for (const event of whole) {
    const locator = event.site;
    assert.equal(locator.digest, digest(raw.subarray(locator.start, locator.end)));
    assert.equal(event.state, "parsed");
  }
});

test("a truncated frame is diagnosed while another valid frame can follow", () => {
  const a = agenda();
  const partial = sequence([a.ask]).subarray(0, -13);
  const following = sequence([a.session]);
  const combined = Buffer.concat([partial, following]);
  const items = decode(combined, [3, partial.length, partial.length + 1]);
  assert.equal(items.length, 2);
  assert.equal(items[0].site.end, partial.length);
  assert.equal(items[0].state, "unreadable");
  if (items[0].state !== "unreadable") throw new Error("incomplete frame accepted");
  assert.equal(items[0].cause, "frame interrupted before end marker");
  assert.equal(items[1].state, "parsed");
  assert.equal(items[1].site.start, partial.length);
});

test("unframed noise and invalid UTF-8 preserve distinguishable ranges", () => {
  const { first } = agenda();
  const noise = Buffer.from("ephemeral forum note\n");
  const malformed = Buffer.from([0x1e, 0xea, 0x80, 0x0a]);
  const expected = sequence([first]);
  const combined = Buffer.concat([noise, malformed, expected, Buffer.from("unknown tail")]);
  const decoded = decode(combined, [2, 10, noise.length + 2, combined.length - 3]);
  assert.deepEqual(decoded.map(row => row.state), ["unreadable", "unreadable", "parsed", "unreadable"]);
  const [a, b,,d] = decoded;
  if (a.state !== "unreadable" || b.state !== "unreadable" || d.state !== "unreadable") throw new Error("bad diagnostics");
  assert.equal(a.cause, "bytes before frame marker");
  assert.match(b.cause, /UTF-8/i);
  assert.equal(d.cause, "bytes outside frame markers");
  assert.equal(d.site.end, combined.length);
});

test("bounded frames retain a usable next record and cap the physical source", () => {
  const long = Buffer.alloc(FRAME_LIMIT + 12, 0x41);
  long[0] = 0x1e;
  long[long.length - 1] = 0x0a;
  const next = sequence([agenda().chair]);
  const found = decode(Buffer.concat([long, next]), [1, FRAME_LIMIT, long.length - 1]);
  assert.equal(found.length, 2);
  const issue = found[0];
  if (issue.state !== "unreadable") throw new Error("oversized frame accepted");
  assert.equal(issue.cause, "frame byte limit exceeded");
  assert.equal(issue.site.digest, digest(long));
  assert.equal(found[1].site.start, long.length);
  const reader = new Sequence("START", entry);
  assert.throws(() => reader.feedData(Buffer.alloc(INPUT_LIMIT + 1)), /feed byte limit/);
  assert.equal(reader.feedData(next).length, 1);
  assert.deepEqual(reader.finish(), []);
  assert.deepEqual(reader.finish(), []);
  assert.throws(() => reader.feedData(next), /completed feed/);
});

test("empty and incomplete closing lines are separately named", () => {
  const empty = Buffer.from([0x1e, 0x0a]);
  const incomplete = sequence([agenda().call]).subarray(0, -1);
  const report = decode(Buffer.concat([empty, incomplete]), [1, 2, 3]);
  assert.equal(report.length, 2);
  assert.equal(report[0].state, "unreadable");
  assert.equal(report[1].state, "unreadable");
  if (report[1].state !== "unreadable") throw new Error("incomplete row accepted");
  assert.equal(report[1].cause, "feed ended before frame terminator");
  assert.equal(report[1].site.start, 2);
});

test("six typed documents enforce field ownership, times and logical references", () => {
  const a = agenda();
  for (const row of Object.values(a)) {
    assert.deepEqual(entry(JSON.parse(JSON.stringify(row))), row);
  }
  assert.equal(symbol("ROUND-TABLE"), "ROUND-TABLE");
  assert.equal(scalar(0, 0, 10, "interval index"), 0);
  assert.throws(() => symbol("ROUND/table"), /identifier/);
  assert.throws(() => exact([],"caption".split(" ")), /dialogue document/);
  assert.throws(() => entry({ ...a.call, partCount: 0 }), /part count/);
  assert.throws(() => entry({ ...a.session, ends: 99 }), /session end/);
  assert.throws(() => entry({ ...a.decision, uses: ["COLLATE", "COLLATE"] }), /reference repeated/);
  assert.throws(() => entry({ ...a.first, text: "with\nnewline" }), /text violates/);
  assert.throws(() => entry({ ...a.first, extra: true }), /fields do not match/);
});

test("highest version wins by cutoff while competing equal versions remain separately traceable", () => {
  const a = agenda();
  const raw = files();
  const newer = { ...a.ask, words: "重新核对资料范围", time: 700, generation: 2 };
  const other = { ...newer, words: "核对交接日期" };
  const closer = { ...newer, words: "更正版正式确认", time: 790, generation: 3 };
  const source = { ...raw, ONE: sequence([newer]), TWO: sequence([other, closer]) };
  const ledger = fromBuffers(source, 1).history;
  const reverse = fromBuffers(Object.fromEntries(Object.entries(source).reverse()), 65_536).history;
  assert.equal(ledger.current(699).get(a.ask.room, "ask", a.ask.id)?.data.words, a.ask.words);
  const disputed = ledger.current(700);
  assert.deepEqual(disputed.conflicts, reverse.current(700).conflicts);
  const problem = showConflict(disputed, a.ask.room, "ask", a.ask.id);
  assert.equal(problem.known, false);
  assert.ok("sites" in problem && problem.sites);
  assert.deepEqual(problem.sites.map(x => x.feed), ["ONE", "TWO"]);
  assert.equal(ledger.current(790).get(a.ask.room, "ask", a.ask.id)?.data.words, closer.words);
});

test("byte and room inventories separate originals from repeated locations and other rooms", () => {
  const a = agenda();
  const raw = files();
  const extra = sequence([{ ...a.ask, room: "OTHER" }, a.ask, a.ask]);
  const report = fromBuffers({ ...raw, EXTRA: extra }, 5).history.current(800);
  const summary = roomInventory(report, a.ask.room, 1);
  assert.equal(summary.number, 7);
  assert.equal(summary.omitted, 6);
  assert.equal(summary.counts.page, 2);
  const located = feedWindow(report, "EXTRA", 0, extra.length, 2);
  assert.deepEqual(located.counts, { verified: 3, disputed: 0, invalid: 0 });
  assert.equal(located.omitted, 1);
  const footprint = physicalLedger(report, "EXTRA", 1);
  assert.ok(footprint.ready);
  assert.equal(footprint.lengths.verified, extra.length);
  assert.equal(footprint.omitted, 2);
  const refs = report.get(a.ask.room, "ask", a.ask.id)?.sites ?? [];
  assert.equal(refs.length, 3);
  assert.equal(sortedSites(refs.concat(refs)).length, 3);
});
