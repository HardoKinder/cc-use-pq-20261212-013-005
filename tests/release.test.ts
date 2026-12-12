import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agenda, files, fromBuffers } from "../examples/forum.js";
import { execute } from "../src/main.js";
import { openFeeds } from "../src/store/disk.js";
import { draft, receipt, replay } from "../src/publication/export.js";
import { destinations, sendMinutes, checkDelivery, sharedProof } from "../src/publication/handoff.js";
import { requests, reviewDesk } from "../src/publication/adjudication.js";
import { sequence } from "../src/wire/sequence.js";

const { session, chair, ask, decision } = agenda();
const room = session.room;
const cutoff = 650;
function published() {
  const bytes = files();
  const original = fromBuffers(bytes, 30);
  const view = original.history.current(cutoff);
  const accepted = draft(view, room, cutoff);
  assert.ok(accepted.exported);
  return { bytes, original, view, accepted };
}

test("a reproducible publication captures original evidence for tool fragments and decisions", async () => {
  const { accepted, original } = published();
  assert.equal(accepted.file.room, room);
  assert.equal(accepted.file.cutoff, cutoff);
  assert.deepEqual(accepted.file.questionIds, [ask.id]);
  assert.equal(accepted.file.cites.length, 7);
  assert.deepEqual(accepted.file.cites.map(x => x.feed), ["OPENING", "OPENING", "OPENING", "RECORD", "TOOLS", "TOOLS", "TOOLS"]);
  assert.equal(accepted.body[0].answers[0].tool, "INDEX");
  assert.deepEqual(receipt(accepted.file), accepted.file);
  const checked = await replay(accepted.file, at => original.history.current(at), original.read);
  assert.deepEqual(checked, { ok: true, room, count: 1, rendered: accepted.file.rendered });
});

test("physical proof validation rejects missing sources and mismatching digest independently", async () => {
  const { bytes, accepted, original } = published();
  const incomplete = fromBuffers({ ...bytes, TOOLS: bytes.TOOLS.subarray(0, -6) }, 7);
  const check = await replay(accepted.file, at => incomplete.history.current(at), incomplete.read);
  assert.equal(check.ok, false);
  if (check.ok || !("site" in check)) throw new Error("expected physical evidence rejection");
  assert.equal(check.reason, "could not recover physical evidence");
  assert.equal(check.site.feed, "TOOLS");
  const result = await replay({ ...accepted.file, cutoff: 300 }, at => original.history.current(at), original.read);
  assert.deepEqual(result, { ok: false, reason: "minutes receipt content differs" });
  const after = await replay(accepted.file, () => original.history.current(90), original.read);
  assert.deepEqual(after, { ok: false, reason: "forum minutes changed when replayed at the recorded time" });
});

test("a newly issued withdrawal cannot retroactively alter a prior historical receipt", async () => {
  const { bytes, accepted } = published();
  const late = sequence([{ ...decision, id: "LATE", time: 700, result: "retract", uses: [] }]);
  const complete = fromBuffers({ ...bytes, LATE: late }, 1);
  const current = draft(complete.history.current(780), room, 780);
  assert.deepEqual(current, { exported: false, reason: "no authorized question and response" });
  assert.equal((await replay(accepted.file, time => complete.history.current(time), complete.read)).ok, true);
});

test("shipping allowance defers an order by one byte and allows independent replay", async () => {
  const { view, original } = published();
  const require = [{ room, destination: "CATALOGUE" }];
  const first = await sendMinutes(view, cutoff, require, 4096, original.read);
  assert.ok(first.used > 0);
  assert.equal(first.decisions[0].bytes, first.used);
  const enough = await sendMinutes(view, cutoff, require, first.used, original.read);
  assert.equal(enough.decisions[0].sent, true);
  const lower = await sendMinutes(view, cutoff, require, first.used - 1, original.read);
  assert.equal(lower.decisions[0].sent, false);
  assert.equal(lower.groups.length, 0);
  const checked = await checkDelivery(enough, t => original.history.current(t));
  assert.equal(checked.ok, true);
  assert.equal(checked.bytes, first.used);
});

test("each recipient is billed for actual physical copies and overall totals are checked", async () => {
  const { view, original } = published();
  const second = [{ room, destination: "LIBRARY" }, { room, destination: "CATALOGUE" }];
  const shipped = await sendMinutes(view, cutoff, second, 8192, original.read);
  assert.equal(shipped.groups.length, 2);
  const copies = sharedProof(shipped);
  assert.equal(copies.physical, 7);
  assert.equal(copies.repeatedlySent.length, 7);
  assert.equal(copies.distinctBytes * 2, shipped.used);
  assert.deepEqual(copies.repeatedlySent[0].destinations, ["CATALOGUE", "LIBRARY"]);
  await assert.rejects(checkDelivery({ ...shipped, allowance: shipped.used - 1 }, t => original.history.current(t)), /receipt bytes/);
  assert.equal((await checkDelivery({ ...shipped, used: shipped.used - 1 }, t => original.history.current(t))).ok, false);
  assert.throws(() => destinations([second[0], second[0]]), /duplicate destination/);
});

test("unlisted extra or damaged package ranges are rejected during transport verification", async () => {
  const { view, original } = published();
  const shipped = await sendMinutes(view, cutoff, [{ room, destination: "LIBRARY" }], 8192, original.read);
  const current = shipped.groups[0];
  const lookup = (t: number) => original.history.current(t);
  await assert.rejects(checkDelivery({ ...shipped, groups: [current, current] }, lookup), /destination appears twice/);
  const duplicated = { ...current, materials: [...current.materials, current.materials[0]] };
  await assert.rejects(checkDelivery({ ...shipped, groups: [duplicated] }, lookup), /duplicated material/);
  const altered = { ...current, materials: [{ ...current.materials[0], text: "X" + current.materials[0].text.slice(1) }, ...current.materials.slice(1)] };
  await assert.rejects(checkDelivery({ ...shipped, groups: [altered] }, lookup), /physical proof/);
});

test("particular reviewers need actual room control and enough room for evidence", () => {
  const { view } = published();
  const request = { room, question: ask.id, adjudicator: chair.actual, maximumBytes: 4096 };
  const ready = reviewDesk(view, requests([request]), cutoff, 4096);
  assert.ok(ready.spent > 0);
  assert.equal(ready.output[0].outcome, "available");
  const low = reviewDesk(view, requests([{ ...request, maximumBytes: ready.spent - 1 }]), cutoff, 4096);
  assert.equal(low.spent, 0);
  assert.equal(low.output[0].outcome, "held");
  assert.equal(low.output[0].why, "evidence is larger than this review allowance");
  const wrong = reviewDesk(view, requests([{ ...request, adjudicator: "OTHER" }]), cutoff, 4096);
  assert.equal(wrong.output[0].outcome, "held");
  assert.equal(wrong.output[0].why, "chair did not hold the room at that time");
  assert.throws(() => requests([request, request]), /repeated review request/);
});

test("the application saves actual minutes and detects repeated physical source paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "forum-minutes-"));
  try {
    const sources = Object.entries(files()).map(([feed, bytes]) => ({ feed, file: join(root, feed), bytes }));
    await Promise.all(sources.map(row => writeFile(row.file, row.bytes)));
    const names = sources.map(({ feed, file }) => ({ feed, file }));
    const manifest = join(root, "manifest.json");
    const target = join(root, "receipt.json");
    await writeFile(manifest, JSON.stringify(names));
    const args = ["export", manifest, "1", "650", room, target];
    const generated = await execute(args);
    assert.ok(typeof generated === "object" && "exported" in generated && generated.exported);
    const earlier = await readFile(target, "utf8");
    await assert.rejects(execute(args), { code: "EEXIST" });
    assert.equal(await readFile(target, "utf8"), earlier);
    const reviewed = await execute(["replay", manifest, "65536", "650", target]);
    assert.ok(typeof reviewed === "object" && "ok" in reviewed && reviewed.ok);
    const extra = join(root, "Extra");
    await link(sources[0].file, extra);
    await assert.rejects(openFeeds([...names, { feed: "ALIAS", file: extra }], 30), /repeated physical input/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writing the source after intake prevents the old physical proof from being read", async () => {
  const where = await mkdtemp(join(tmpdir(), "forum-bounded-source-"));
  try {
    const file = join(where, "opening");
    await writeFile(file, files().OPENING);
    const loaded = await openFeeds([{ feed: "ORIGINAL", file }], 23);
    const observed = loaded.ledger.current(cutoff).get(room, "session", room);
    assert.ok(observed);
    const witness = observed.sites[0];
    assert.ok(await loaded.read(witness));
    await writeFile(file, files().OPENING.subarray(0, -1));
    await assert.rejects(loaded.read(witness), /source changed since acquisition/);
  } finally {
    await rm(where, { recursive: true, force: true });
  }
});
