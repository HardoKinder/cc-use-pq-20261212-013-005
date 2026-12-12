import { History } from "../src/store/ledger.js";
import { entry, type Ask, type Call, type Chair, type Decision, type Page, type Session } from "../src/wire/contract.js";
import { digest, Sequence, sequence, type Site } from "../src/wire/sequence.js";

export function agenda(room = "ROUND-TABLE") {
  const common = { room, generation: 1 };
  const session: Session = { ...common, type: "session", id: room, time: 1, starts: 100, ends: 900,
    presenter: "PRESENTER", label: "地方协作应用论坛 🌐" };
  const chair: Chair = { ...common, type: "chair", id: "HANDOFF", time: 110, actual: "MODERATOR",
    from: 460, until: 880, appoints: session.presenter };
  const ask: Ask = { ...common, type: "ask", id: "FIRST", time: 301, attendee: "GUEST", topic: "ACCESS",
    words: "项目资料怎样分批公开？" };
  const first: Page = { ...common, type: "page", id: "PAGE-ONE", call: "COLLATE", time: 390, index: 1, text: "先读公开索引，" };
  const second: Page = { ...first, id: "PAGE-TWO", time: 400, index: 2, text: "再核对引用范围 🌐。" };
  const call: Call = { ...common, type: "call", id: "COLLATE", time: 340, ask: ask.id, user: ask.attendee,
    tool: "INDEX", partCount: 2, length: Buffer.byteLength(first.text + second.text) };
  const decision: Decision = { ...common, type: "decision", id: "APPROVED", time: 620, ask: ask.id, chair: chair.actual,
    uses: [call.id], result: "include" };
  return { session, chair, ask, first, second, call, decision };
}

export function files(changes: Partial<ReturnType<typeof agenda>> = {}) {
  const x = { ...agenda(), ...changes };
  return {
    OPENING: sequence([x.session, x.chair, x.ask]),
    TOOLS: sequence([x.call, x.second, x.first]),
    RECORD: sequence([x.decision]),
  };
}

export function fromBuffers(inputs: Record<string, Buffer>, block: number) {
  const history = new History();
  for (const [label, bytes] of Object.entries(inputs)) {
    const reader = new Sequence(label, entry);
    for (let offset = 0; offset < bytes.length; offset += block) history.add(reader.feedData(bytes.subarray(offset, offset + block)));
    history.add(reader.finish());
  }
  async function read(site: Site) {
    const value = inputs[site.feed]?.subarray(site.start, site.end);
    return value && digest(value) === site.digest ? value : null;
  }
  return { history, read };
}
