import { sortedSites, type Forum, type Observed } from "../store/ledger.js";
import type { Ask, Call, Page, Session } from "../wire/contract.js";
import type { Site } from "../wire/sequence.js";

type Answer = {
  call: string;
  tool: string;
  status: "complete" | "held";
  missing: number[];
  disputed: number[];
  rejected: string[];
  bytes: number;
  latestTime: number;
  text: string | null;
  evidence: Site[];
};

export class Replies {
  private readonly pages = new Map<string, Observed<Page>[]>();
  private readonly calls = new Map<string, Observed<Call>[]>();
  constructor(readonly session: Session, forum: Forum) {
    for (const observed of forum.records(session.room, "page")) {
      const key = observed.data.call;
      const entries = this.pages.get(key) ?? [];
      entries.push(observed);
      this.pages.set(key, entries);
    }
    for (const row of forum.records(session.room, "call")) {
      const values = this.calls.get(row.data.ask) ?? [];
      values.push(row);
      this.calls.set(row.data.ask, values);
    }
  }

  forQuestion(ask: Ask) {
    return (this.calls.get(ask.id) ?? []).map(call => this.assemble(ask, call));
  }

  private assemble(ask: Ask, packet: Observed<Call>): Answer {
    const current = packet.data;
    const discarded = [];
    const found = new Map<number, Map<string, Observed<Page>[]>>();
    const citations = [...packet.sites];
    let latestTime = current.time;
    if (current.time < ask.time || current.time >= this.session.ends) discarded.push("call outside question lifetime");
    if (current.user !== ask.attendee) discarded.push("call requester does not own this question");
    for (const observed of this.pages.get(current.id) ?? []) {
      const page = observed.data;
      citations.push(...observed.sites);
      if (page.time < current.time || page.time >= this.session.ends) {
        discarded.push("page outside call lifetime: " + page.id);
        continue;
      }
      if (page.index > current.partCount) {
        discarded.push("page outside declared positions: " + page.id);
        continue;
      }
      latestTime = Math.max(latestTime, page.time);
      const versions = found.get(page.index) ?? new Map<string, Observed<Page>[]>();
      const content = versions.get(page.text) ?? [];
      content.push(observed);
      versions.set(page.text, content);
      found.set(page.index, versions);
    }
    const disputed = [];
    const missing = [];
    const collected = [];
    let bytes = 0;
    for (let i = 1; i <= current.partCount; i++) {
      const choices = found.get(i);
      if (!choices) {
        missing.push(i);
        continue;
      }
      if (choices.size > 1) {
        disputed.push(i);
        continue;
      }
      const next = choices.keys().next().value!;
      bytes += Buffer.byteLength(next);
      if (bytes <= current.length) collected.push(next);
    }
    if (bytes !== current.length) discarded.push("assembled length differs from call declaration");
    const complete = !discarded.length && !missing.length && !disputed.length;
    return { call: current.id, tool: current.tool, status: complete ? "complete" : "held", missing, disputed,
      rejected: discarded, bytes, latestTime, text: complete ? collected.join("") : null, evidence: sortedSites(citations) };
  }
}
