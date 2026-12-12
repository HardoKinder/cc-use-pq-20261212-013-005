import { exact, scalar, symbol } from "../wire/contract.js";
import { sortedSites, type Forum } from "../store/ledger.js";
import { compose, sessions } from "../meeting/minutes.js";
import { Moderation } from "../meeting/permissions.js";
import { Replies } from "../meeting/answers.js";

export function requests(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new RangeError("wrong number of review requests");
  const identifiers = new Set<string>();
  return raw.map(item => {
    const row = exact(item, ["room", "question", "adjudicator", "maximumBytes"]);
    const room = symbol(row.room);
    const question = symbol(row.question);
    const identity = room + "/" + question;
    if (identifiers.has(identity)) throw new RangeError("repeated review request");
    identifiers.add(identity);
    return { room, question, adjudicator: symbol(row.adjudicator), maximumBytes: scalar(row.maximumBytes, 1, 500_000, "request byte cap") };
  });
}

export function reviewDesk(forum: Forum, list: ReturnType<typeof requests>, age: number, budget: number) {
  scalar(budget, 1, 5 * 1024 * 1024, "review allowance");
  const cache = new Map<string, ReturnType<typeof compose>>();
  const output = [];
  let spent = 0;
  for (const request of list) {
    const source = sessions(forum, request.room)[0];
    let bulletin = cache.get(request.room);
    if (!bulletin) {
      bulletin = compose(forum, request.room, 400);
      cache.set(request.room, bulletin);
    }
    if (!source || !bulletin.available || bulletin.omitted) {
      output.push({ ...request, outcome: "held" as const, why: "room register is missing or too large", amount: 0 });
      continue;
    }
    const authority = new Moderation(source.data, forum).accept(request.adjudicator, age);
    if (!authority.allowed) {
      output.push({ ...request, outcome: "held" as const, why: authority.cause, amount: 0 });
      continue;
    }
    const decision = bulletin.visible.find(x => x.id === request.question);
    if (!decision || decision.outcome !== "included") {
      output.push({ ...request, outcome: "held" as const, why: decision?.reason ?? "question has no published evidence", amount: 0 });
      continue;
    }
    const original = forum.get(request.room, "ask", request.question)!;
    const replies = new Replies(source.data, forum).forQuestion(original.data);
    const current = new Map(replies.map(x => [x.call, x]));
    const required = decision.replies.map(x => current.get(x.call));
    if (required.some(row => row?.status !== "complete")) {
      output.push({ ...request, outcome: "held" as const, why: "question evidence is no longer complete", amount: 0 });
      continue;
    }
    const refs = sortedSites([...source.sites, ...authority.citations, ...decision.provenance]);
    const amount = refs.reduce((n, site) => n + site.end - site.start, 0);
    if (amount > request.maximumBytes || amount > budget - spent) {
      output.push({ ...request, outcome: "held" as const, why: "evidence is larger than this review allowance", amount: 0 });
      continue;
    }
    output.push({ ...request, outcome: "available" as const, amount, refs, decision: decision.decision,
      responses: required.map(item => ({ call: item?.call, bytes: item?.bytes })) });
    spent += amount;
  }
  return { budget, spent, available: budget - spent, output };
}
