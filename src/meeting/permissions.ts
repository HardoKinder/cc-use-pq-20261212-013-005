import { sortedSites, type Forum, type Observed } from "../store/ledger.js";
import { scalar, MAX_TIME, type Chair, type Session } from "../wire/contract.js";
import type { Site } from "../wire/sequence.js";

type Verdict = { allowed: true; who: string; citations: Site[] } | { allowed: false; cause: string; citations: Site[] };

export class Moderation {
  private readonly claims: Observed<Chair>[];
  constructor(readonly session: Session, forum: Forum) {
    this.claims = forum.records(session.room, "chair");
  }

  holder(at: number): Verdict {
    scalar(at, 0, MAX_TIME, "chair time");
    if (at < this.session.starts || at >= this.session.ends) {
      return { allowed: false, cause: "outside scheduled session", citations: [] };
    }
    const candidates = this.claims.filter(({ data }) => data.from <= at && data.until > at && data.time <= at
      && data.appoints === this.session.presenter && data.from >= this.session.starts && data.until <= this.session.ends);
    if (!candidates.length) return { allowed: true, who: this.session.presenter, citations: [] };
    const newest = candidates.reduce((n, row) => Math.max(n, row.data.from), 0);
    const current = candidates.filter(row => row.data.from === newest);
    const chairs = [...new Set(current.map(row => row.data.actual))];
    const citations = sortedSites(current.flatMap(row => row.sites));
    if (chairs.length > 1) return { allowed: false, cause: "competing chair appointments", citations };
    return { allowed: true, who: chairs[0], citations };
  }

  accept(person: string, at: number): Verdict {
    const result = this.holder(at);
    if (!result.allowed || result.who === person) return result;
    return { allowed: false, cause: "chair did not hold the room at that time", citations: result.citations };
  }

  periods(a: number, b: number) {
    scalar(a, 0, MAX_TIME - 1, "office range start");
    scalar(b, a + 1, MAX_TIME, "office range end");
    const points = new Set([a, b]);
    for (const row of this.claims) {
      for (const time of [row.data.time, row.data.from, row.data.until]) {
        if (time > a && time < b) points.add(time);
      }
    }
    for (const mark of [this.session.starts, this.session.ends]) {
      if (a < mark && mark < b) points.add(mark);
    }
    const ordered = [...points].sort((left, right) => left - right);
    return ordered.slice(0, -1).map((from, index) => ({ from, until: ordered[index + 1], verdict: this.holder(from) }));
  }
}
