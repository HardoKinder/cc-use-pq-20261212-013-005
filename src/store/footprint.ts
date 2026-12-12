import type { Forum } from "./ledger.js";
import { feedWindow } from "./inspect.js";
import { INPUT_LIMIT } from "../wire/sequence.js";
import { scalar, symbol } from "../wire/contract.js";

export function physicalLedger(forum: Forum, feed: string, maximum: number) {
  symbol(feed);
  scalar(maximum, 1, 200, "physical ledger limit");
  const summary = feedWindow(forum, feed, 0, INPUT_LIMIT, 200);
  const combined = { verified: 0, disputed: 0, invalid: 0 };
  const anchored = { start: Number.MAX_SAFE_INTEGER, end: 0 };
  if (summary.omitted) return { ready: false as const, cause: "large feed requires a fixed byte window", summary: summary.counts };
  for (const row of summary.picked) {
    combined[row.state] += row.place.end - row.place.start;
    anchored.start = Math.min(anchored.start, row.place.start);
    anchored.end = Math.max(anchored.end, row.place.end);
  }
  const findings = summary.picked.slice(0, maximum).map(x => ({
    from: x.place.start, until: x.place.end, state: x.state, kind: x.type, id: x.id, detail: x.cause,
  }));
  return { ready: true as const, feed, first: summary.picked.length ? anchored.start : null, end: anchored.end,
    counts: summary.counts, lengths: combined, findings, omitted: summary.picked.length - findings.length };
}
