import { sortedSites, type Forum } from "./ledger.js";
import { scalar, symbol, type Entry } from "../wire/contract.js";
import { INPUT_LIMIT, type Site } from "../wire/sequence.js";

const classes = ["session", "chair", "ask", "call", "page", "decision"] as const;
type Reading = { place: Site; id: string | null; type: Entry["type"] | null; state: "verified" | "disputed" | "invalid"; cause: string | null };

export function roomInventory(state: Forum, room: string, maximum: number) {
  symbol(room);
  scalar(maximum, 1, 200, "inventory limit");
  const chosen = [];
  const counts = { session: 0, chair: 0, ask: 0, call: 0, page: 0, decision: 0 };
  const evidence = new Set<string>();
  for (const kind of classes) {
    const matches = state.records(room, kind);
    counts[kind] = matches.length;
    for (const item of matches) {
      for (const ref of item.sites) evidence.add(ref.feed);
      if (chosen.length < maximum) chosen.push({ id: item.data.id, type: item.data.type, generation: item.data.generation,
        time: item.data.time, evidence: item.sites });
    }
  }
  const number = Object.values(counts).reduce((all, n) => all + n, 0);
  return { room, counts, number, disputed: state.conflicts.filter(row => row.identity.startsWith(room + "/")).length,
    evidence: [...evidence].sort(), chosen, omitted: number - chosen.length };
}

export function feedWindow(state: Forum, feed: string, left: number, right: number, limit: number) {
  symbol(feed);
  scalar(left, 0, INPUT_LIMIT - 1, "starting byte");
  scalar(right, left + 1, INPUT_LIMIT, "ending byte");
  scalar(limit, 1, 200, "feed window limit");
  const picked: Reading[] = [];
  function contains(place: Site) {
    return place.feed === feed && place.start < right && place.end > left;
  }
  for (const room of state.rooms()) {
    for (const kind of classes) {
      for (const item of state.records(room, kind)) {
        for (const place of item.sites) {
          if (contains(place)) picked.push({ place, id: item.data.id, type: kind, state: "verified", cause: null });
        }
      }
    }
  }
  for (const conflict of state.conflicts) {
    for (const row of conflict.copies) {
      for (const place of row.sites) {
        if (contains(place)) picked.push({ place, id: row.data.id, type: row.data.type, state: "disputed", cause: conflict.identity });
      }
    }
  }
  for (const row of state.defects) {
    if (contains(row.site)) picked.push({ place: row.site, id: null, type: null, state: "invalid", cause: row.cause });
  }
  picked.sort((a, b) => a.place.start - b.place.start || a.place.end - b.place.end);
  const counts = { verified: 0, disputed: 0, invalid: 0 };
  for (const row of picked) counts[row.state]++;
  return { feed, left, right, counts, picked: picked.slice(0, limit), omitted: Math.max(0, picked.length - limit) };
}

export function showConflict(state: Forum, room: string, type: Entry["type"], id: string) {
  symbol(room);
  symbol(id);
  const member = state.get(room, type, id);
  if (member) return { known: true as const, data: member.data, sites: member.sites };
  const current = state.conflicts.find(row => row.identity === [room, type, id].join("/"));
  if (!current) return { known: false as const, cause: "not present in the current view" };
  return { known: false as const, cause: "multiple physical records compete for the same identity",
    alternatives: current.copies, sites: sortedSites(current.copies.flatMap(row => row.sites)) };
}
