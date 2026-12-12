import type { Entry } from "../wire/contract.js";
import type { Packet, Site } from "../wire/sequence.js";

export type Observed<T extends Entry = Entry> = { data: T; sites: Site[] };
export type Revision = { identity: string; copies: Observed[] };

export function sortedSites(input: Site[]) {
  const refs = new Map<string, Site>();
  for (const place of input) refs.set(`${place.feed}/${place.start}/${place.end}/${place.digest}`, place);
  return Array.from(refs.values()).sort((a, b) => a.feed.localeCompare(b.feed, "en") || a.start - b.start || a.end - b.end);
}

export class History {
  private readonly editions = new Map<string, Map<string, Observed>>();
  private readonly invalid: Extract<Packet<Entry>, { state: "unreadable" }>[] = [];
  private count = 0;
  add(records: Packet<Entry>[]) {
    if (this.count + records.length > 72_000) throw new RangeError("forum ledger exceeds entry allowance");
    this.count += records.length;
    for (const record of records) {
      if (record.state === "unreadable") {
        this.invalid.push(record);
        continue;
      }
      const d = record.data;
      const category = d.room + "/" + d.type + "/" + d.id;
      const base = this.editions.get(category) ?? new Map<string, Observed>();
      const value = JSON.stringify(d);
      const known = base.get(value);
      if (known) known.sites.push(record.site);
      else base.set(value, { data: d, sites: [record.site] });
      this.editions.set(category, base);
    }
  }

  current(cutoff: number) {
    const visible = new Map<string, Observed>();
    const conflicts: Revision[] = [];
    for (const [name, entries] of this.editions) {
      const ready = Array.from(entries).filter(([, item]) => item.data.time <= cutoff);
      if (!ready.length) continue;
      const newest = ready.reduce((n, [, ref]) => Math.max(n, ref.data.generation), 0);
      const candidates = ready.filter(([, item]) => item.data.generation === newest)
        .sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([, item]) => ({ data: item.data, sites: sortedSites(item.sites) }));
      if (candidates.length === 1) visible.set(name, candidates[0]);
      else conflicts.push({ identity: name, copies: candidates });
    }
    const defects = this.invalid.toSorted((a, b) => a.site.feed.localeCompare(b.site.feed, "en") || a.site.start - b.site.start);
    return new Forum(visible, conflicts.sort((a, b) => a.identity.localeCompare(b.identity, "en")), defects);
  }
}

export class Forum {
  private readonly groups = new Map<string, Observed[]>();
  constructor(
    private readonly data: Map<string, Observed>,
    readonly conflicts: Revision[],
    readonly defects: Extract<Packet<Entry>, { state: "unreadable" }>[],
  ) {
    for (const record of data.values()) {
      const name = record.data.room + "/" + record.data.type;
      const group = this.groups.get(name) ?? [];
      group.push(record);
      this.groups.set(name, group);
    }
    for (const rows of this.groups.values()) rows.sort((a, b) => a.data.time - b.data.time || a.data.id.localeCompare(b.data.id, "en"));
  }

  get<K extends Entry["type"]>(room: string, type: K, id: string) {
    return this.data.get(room + "/" + type + "/" + id) as Observed<Extract<Entry, { type: K }>> | undefined;
  }

  records<K extends Entry["type"]>(room: string, type: K) {
    return (this.groups.get(room + "/" + type) ?? []) as Observed<Extract<Entry, { type: K }>>[];
  }

  rooms() {
    return Array.from(new Set(Array.from(this.data.values()).map(item => item.data.room))).sort();
  }
}
