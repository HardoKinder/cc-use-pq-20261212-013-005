import { sortedSites, type Forum } from "../store/ledger.js";
import { exact, scalar, symbol, MAX_TIME } from "../wire/contract.js";
import { digest, type Site } from "../wire/sequence.js";
import { draft, receipt, replay, type Pass } from "./export.js";
import type { ViewSource } from "../store/disk.js";

const MAX_HANDOFF = 8 * 1024 * 1024;
const MAX_SESSIONS = 60;
type Request = { room: string; destination: string };
type Material = { site: Site; text: string };
type Group = { destination: string; passes: Pass[]; materials: Material[] };

function locate(site: Site) {
  return `${site.feed}/${site.start}/${site.end}/${site.digest}`;
}

export function destinations(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SESSIONS) throw new RangeError("invalid requested session count");
  const seen = new Set<string>();
  return raw.map(item => {
    const r = exact(item, ["room", "destination"]);
    const planned = { room: symbol(r.room), destination: symbol(r.destination) };
    const key = planned.destination + "/" + planned.room;
    if (seen.has(key)) throw new RangeError("duplicate destination room");
    seen.add(key);
    return planned;
  });
}

export async function sendMinutes(forum: Forum, at: number, orders: Request[], allowance: number, read: ViewSource) {
  scalar(at, 0, MAX_TIME, "send time");
  scalar(allowance, 1, MAX_HANDOFF, "handoff allowance");
  const groups = new Map<string, { entries: Map<string, Material>; passes: Pass[] }>();
  const decisions = [];
  let used = 0;
  for (const request of orders) {
    const selected = draft(forum, request.room, at);
    if (!selected.exported) {
      decisions.push({ ...request, sent: false, bytes: 0, reason: selected.reason });
      continue;
    }
    const chosen = groups.get(request.destination) ?? { entries: new Map<string, Material>(), passes: [] };
    const refs = selected.file.cites.filter(row => !chosen.entries.has(locate(row)));
    const bytes = refs.reduce((total, row) => total + row.end - row.start, 0);
    if (used + bytes > allowance) {
      decisions.push({ ...request, sent: false, bytes: 0, reason: "destination materials exceed remaining bytes" });
      continue;
    }
    const delivered = [];
    for (const site of refs) {
      const data = await read(site);
      if (!data || data.length !== site.end - site.start || digest(data) !== site.digest) {
        throw new RangeError("original evidence changed while assembling a handoff");
      }
      delivered.push({ site, text: data.toString("base64") });
    }
    for (const item of delivered) chosen.entries.set(locate(item.site), item);
    chosen.passes.push(selected.file);
    groups.set(request.destination, chosen);
    decisions.push({ ...request, sent: true, bytes, reason: null });
    used += bytes;
  }
  return { at, allowance, used, decisions, groups: Array.from(groups, ([destination, group]): Group => ({
    destination, passes: group.passes, materials: [...group.entries.values()],
  })) };
}

export async function checkDelivery(
  sent: Awaited<ReturnType<typeof sendMinutes>>, get: (time: number) => Forum,
) {
  scalar(sent.allowance, 1, MAX_HANDOFF, "received allowance");
  scalar(sent.used, 0, sent.allowance, "declared receipt bytes");
  if (sent.groups.length > MAX_SESSIONS) {
    throw new RangeError("received destination count is outside its limits");
  }
  let overall = 0;
  const observed = new Set<string>();
  const replies = [];
  for (const group of sent.groups) {
    if (observed.has(group.destination)) throw new RangeError("same destination appears twice");
    observed.add(group.destination);
    const needed = new Set(group.passes.flatMap(item => receipt(item).cites.map(locate)));
    const materials = new Map<string, Buffer>();
    for (const { site, text } of group.materials) {
      const key = locate(site);
      const size = site.end - site.start;
      if (!needed.has(key) || materials.has(key) || size < 1 || text.length !== Math.ceil(size / 3) * 4) {
        throw new RangeError("unsupported or duplicated material in delivery");
      }
      const binary = Buffer.from(text, "base64");
      if (binary.length !== size || binary.toString("base64") !== text || digest(binary) !== site.digest) {
        throw new RangeError("material does not match its physical proof");
      }
      materials.set(key, binary);
      overall += size;
      if (overall > MAX_HANDOFF || overall > sent.allowance) throw new RangeError("delivered materials exceed budget");
    }
    const checked = [];
    for (const item of group.passes) {
      checked.push(await replay(item, get, async x => materials.get(locate(x)) ?? null));
    }
    replies.push({ destination: group.destination, checked });
  }
  return { ok: replies.length > 0 && overall === sent.used && replies.every(row => row.checked.length && row.checked.every(item => item.ok)),
    bytes: overall, replies };
}

export function sharedProof(packet: Awaited<ReturnType<typeof sendMinutes>>) {
  const all = new Map<string, { site: Site; destinations: string[] }>();
  for (const group of packet.groups) {
    for (const material of group.materials) {
      const id = locate(material.site);
      const row = all.get(id) ?? { site: material.site, destinations: [] };
      row.destinations.push(group.destination);
      all.set(id, row);
    }
  }
  return { physical: all.size, distinctBytes: sortedSites([...all.values()].map(row => row.site))
      .reduce((total, site) => total + site.end - site.start, 0),
    repeatedlySent: [...all.values()].filter(x => x.destinations.length > 1).map(row => ({ ...row, destinations: row.destinations.toSorted() })) };
}
