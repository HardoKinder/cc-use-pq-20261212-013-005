import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { jsonInput, openFeeds } from "./store/disk.js";
import { scalar, symbol, MAX_TIME, type Entry } from "./wire/contract.js";
import { INPUT_LIMIT } from "./wire/sequence.js";
import { activity, compose, sessions } from "./meeting/minutes.js";
import { chairPeriods, compareMinutes, inspectQuestion, topicTotals } from "./meeting/audit.js";
import { compareCall, incompleteCalls, toolDigest, uncitedResponses } from "./meeting/queue.js";
import { feedWindow, roomInventory, showConflict } from "./store/inspect.js";
import { draft, replay } from "./publication/export.js";
import { checkDelivery, destinations, sendMinutes, sharedProof } from "./publication/handoff.js";
import { moderatorReview, reconcile, subscription } from "./meeting/dependencies.js";
import { programDigest, publishedBefore, topicsInRoom } from "./publication/audience.js";
import { decisionClock, forumSchedule, questionAcrossRooms } from "./meeting/rollup.js";
import { reviewDesk, requests } from "./publication/adjudication.js";
import { physicalLedger } from "./store/footprint.js";

const HELP = [
  "minutes MANIFEST BLOCK AT ROOM LIMIT",
  "why MANIFEST BLOCK AT ROOM QUESTION",
  "chairs MANIFEST BLOCK AT ROOM FROM UNTIL LIMIT",
  "topic MANIFEST BLOCK AT TOPIC LIMIT",
  "compare MANIFEST BLOCK AT ROOM LATER LIMIT",
  "activity MANIFEST BLOCK AT ROOM USER FROM UNTIL LIMIT",
  "incomplete MANIFEST BLOCK AT ROOM LIMIT",
  "call-compare MANIFEST BLOCK AT ROOM FIRST SECOND",
  "tool MANIFEST BLOCK AT ROOM TOOL LIMIT",
  "uncited MANIFEST BLOCK AT ROOM LIMIT",
  "inventory MANIFEST BLOCK AT ROOM LIMIT",
  "feed MANIFEST BLOCK AT FEED FROM UNTIL LIMIT",
  "conflict MANIFEST BLOCK AT ROOM TYPE ID",
  "export MANIFEST BLOCK AT ROOM PATH",
  "replay MANIFEST BLOCK AT PATH",
  "send MANIFEST BLOCK AT REQUESTS BYTE-LIMIT",
  "links MANIFEST BLOCK AT ROOM LIMIT",
  "member MANIFEST BLOCK AT ROOM USER LIMIT",
  "moderation MANIFEST BLOCK AT ROOM FROM UNTIL LIMIT",
  "program MANIFEST BLOCK AT LIMIT",
  "room-topics MANIFEST BLOCK AT ROOM LIMIT",
  "published-by MANIFEST BLOCK AT ROOM DATE LIMIT",
  "decision-clock MANIFEST BLOCK AT ROOM FROM UNTIL LIMIT",
  "schedule MANIFEST BLOCK AT FROM UNTIL LIMIT",
  "attendee MANIFEST BLOCK AT USER TOPIC LIMIT",
  "physical MANIFEST BLOCK AT FEED LIMIT",
  "review MANIFEST BLOCK AT REQUESTS BYTES",
].join("\n");

function integer(raw: string, high: number, label: string, low = 0) {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(raw)) throw new RangeError("invalid " + label);
  return scalar(Number(raw), low, high, label);
}

function tag(raw: string): Entry["type"] {
  if (raw === "session" || raw === "chair" || raw === "ask" || raw === "call" || raw === "page" || raw === "decision") return raw;
  throw new RangeError("record type unsupported");
}

const time = (value: string) => integer(value, MAX_TIME, "forum time");
const cap = (value: string, high = 200) => integer(value, high, "result cap", 1);
const offset = (value: string) => integer(value, INPUT_LIMIT, "feed offset");

export async function execute(args: string[]) {
  const [action, source, size, date, ...parameters] = args;
  if (!action || action === "--help") return HELP;
  const width = integer(size, 65_536, "read block", 1);
  const cutoff = time(date);
  const { ledger, read } = await openFeeds(await jsonInput(source), width);
  const forum = ledger.current(cutoff);
  switch (action) {
    case "minutes": return compose(forum, symbol(parameters[0]), cap(parameters[1], 400));
    case "why": return inspectQuestion(forum, parameters[0], parameters[1]);
    case "chairs": return chairPeriods(forum, parameters[0], time(parameters[1]), time(parameters[2]), cap(parameters[3]));
    case "topic": return topicTotals(forum, parameters[0], cap(parameters[1]));
    case "compare": return compareMinutes(forum, ledger.current(time(parameters[1])), symbol(parameters[0]), cap(parameters[2]));
    case "incomplete": return incompleteCalls(forum, parameters[0], cap(parameters[1]));
    case "call-compare": return compareCall(forum, parameters[0], parameters[1], parameters[2]);
    case "tool": return toolDigest(forum, parameters[0], parameters[1], cap(parameters[2]));
    case "uncited": return uncitedResponses(forum, parameters[0], cap(parameters[1]));
    case "inventory": return roomInventory(forum, parameters[0], cap(parameters[1]));
    case "feed": return feedWindow(forum, parameters[0], offset(parameters[1]), offset(parameters[2]), cap(parameters[3]));
    case "conflict": return showConflict(forum, parameters[0], tag(parameters[1]), parameters[2]);
    case "links": return reconcile(forum, parameters[0], cap(parameters[1]));
    case "member": return subscription(forum, parameters[0], parameters[1], cap(parameters[2]));
    case "program": return programDigest(forum, cap(parameters[0], 100));
    case "room-topics": return topicsInRoom(forum, parameters[0], cap(parameters[1]));
    case "published-by": return publishedBefore(forum, parameters[0], time(parameters[1]), cap(parameters[2]));
    case "decision-clock": return decisionClock(forum, parameters[0], time(parameters[1]), time(parameters[2]), cap(parameters[3]));
    case "schedule": return forumSchedule(forum, time(parameters[0]), time(parameters[1]), cap(parameters[2]));
    case "attendee": return questionAcrossRooms(forum, parameters[0], parameters[1], cap(parameters[2]));
    case "physical": return physicalLedger(forum, parameters[0], cap(parameters[1]));
    case "review": return reviewDesk(forum, requests(await jsonInput(parameters[0])), cutoff,
      integer(parameters[1], 5 * 1024 * 1024, "review bytes", 1));
    case "moderation": {
      const from = time(parameters[1]);
      const until = scalar(time(parameters[2]), from + 1, MAX_TIME, "moderation end");
      return moderatorReview(forum, parameters[0], from, until, cap(parameters[3]));
    }
    case "activity": {
      const match = sessions(forum, symbol(parameters[0]))[0];
      if (!match) return { found: false, reason: "room is not in the ledger" };
      const start = time(parameters[2]);
      const end = scalar(time(parameters[3]), start + 1, MAX_TIME, "activity end");
      return activity(forum, match.data, parameters[1], start, end, cap(parameters[4]));
    }
    case "export": {
      const file = draft(forum, symbol(parameters[0]), cutoff);
      if (!file.exported) return file;
      await writeFile(parameters[1], JSON.stringify(file.file) + "\n", { flag: "wx" });
      return { exported: true as const, saved: parameters[1], hash: file.file.hash, minutes: file.body };
    }
    case "replay": return replay(await jsonInput(parameters[0]), at => ledger.current(at), read);
    case "send": {
      const commands = destinations(await jsonInput(parameters[0]));
      const allowance = integer(parameters[1], 8 * 1024 * 1024, "dispatch allowance", 1);
      const packet = await sendMinutes(forum, cutoff, commands, allowance, read);
      return { ...packet, verified: await checkDelivery(packet, at => ledger.current(at)), shared: sharedProof(packet) };
    }
    default: throw new RangeError(HELP);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await execute(process.argv.slice(2));
    process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
