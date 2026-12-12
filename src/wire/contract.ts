type Common = { id: string; room: string; time: number; generation: number };
export type Session = Common & { type: "session"; label: string; starts: number; ends: number; presenter: string };
export type Chair = Common & { type: "chair"; actual: string; from: number; until: number; appoints: string };
export type Ask = Common & { type: "ask"; attendee: string; topic: string; words: string };
export type Call = Common & { type: "call"; ask: string; user: string; tool: string; partCount: number; length: number };
export type Page = Common & { type: "page"; call: string; index: number; text: string };
export type Decision = Common & { type: "decision"; ask: string; chair: string; uses: string[]; result: "include" | "retract" };
export type Entry = Session | Chair | Ask | Call | Page | Decision;
export const MAX_TIME = 4_102_444_800;

export function symbol(raw: unknown) {
  if (typeof raw !== "string" || !/^[A-Z][A-Z0-9-]{0,34}$/.test(raw)) throw new RangeError("invalid dialogue identifier");
  return raw;
}
export function scalar(raw: unknown, low: number, high: number, label: string) {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < low || raw > high) throw new RangeError("invalid " + label);
  return raw;
}
export function exact(raw: unknown, labels: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RangeError("invalid dialogue document");
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== labels.length || labels.some(name => !Object.hasOwn(record, name))) {
    throw new RangeError("document fields do not match its type");
  }
  return record;
}
function message(raw: unknown, byteLimit: number, blank = false) {
  if (typeof raw !== "string" || (!blank && !raw.trim()) || Buffer.byteLength(raw) > byteLimit || /[\p{Cc}]/u.test(raw)) {
    throw new RangeError("text violates record bounds");
  }
  return raw;
}
function list(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 24) throw new RangeError("incorrect number of evidence references");
  const references = raw.map(symbol);
  if (new Set(references).size !== references.length) throw new RangeError("evidence reference repeated");
  return references;
}
export function entry(raw: unknown): Entry {
  if (!raw || typeof raw !== "object" || !("type" in raw)) throw new RangeError("document type missing");
  const names = ["type", "id", "room", "time", "generation"];
  const base = (row: Record<string, unknown>) => ({
    id: symbol(row.id), room: symbol(row.room), time: scalar(row.time, 0, MAX_TIME, "event time"),
    generation: scalar(row.generation, 1, 1000, "revision counter"),
  });
  switch (raw.type) {
    case "session": {
      const row = exact(raw, names.concat("label", "starts", "ends", "presenter"));
      const starts = scalar(row.starts, 0, MAX_TIME - 1, "session start");
      return { ...base(row), type: raw.type, label: message(row.label, 1000), starts,
        ends: scalar(row.ends, starts + 1, MAX_TIME, "session end"), presenter: symbol(row.presenter) };
    }
    case "chair": {
      const row = exact(raw, names.concat("actual", "from", "until", "appoints"));
      const from = scalar(row.from, 0, MAX_TIME - 1, "office start");
      return { ...base(row), type: raw.type, actual: symbol(row.actual), from,
        until: scalar(row.until, from + 1, MAX_TIME, "office end"), appoints: symbol(row.appoints) };
    }
    case "ask": {
      const row = exact(raw, names.concat("attendee", "topic", "words"));
      return { ...base(row), type: raw.type, attendee: symbol(row.attendee), topic: symbol(row.topic), words: message(row.words, 8000) };
    }
    case "call": {
      const row = exact(raw, names.concat("ask", "user", "tool", "partCount", "length"));
      return { ...base(row), type: raw.type, ask: symbol(row.ask), user: symbol(row.user), tool: symbol(row.tool),
        partCount: scalar(row.partCount, 1, 120, "response part count"), length: scalar(row.length, 0, 180_000, "response length") };
    }
    case "page": {
      const row = exact(raw, names.concat("call", "index", "text"));
      return { ...base(row), type: raw.type, call: symbol(row.call), index: scalar(row.index, 1, 120, "page order"),
        text: message(row.text, 32 * 1024, true) };
    }
    case "decision": {
      const row = exact(raw, names.concat("ask", "chair", "uses", "result"));
      if (row.result !== "include" && row.result !== "retract") throw new RangeError("unknown editorial decision");
      return { ...base(row), type: raw.type, ask: symbol(row.ask), chair: symbol(row.chair), uses: list(row.uses), result: row.result };
    }
    default: throw new RangeError("unknown document kind");
  }
}
