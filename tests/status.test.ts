import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  announceReply,
  attemptOf,
  ceilingCommand,
  ceilingLine,
  continuationOf,
  continuationSkipped,
  routerBypassed,
  notificationOf,
  originOf,
  reasonsOf,
  replySummary,
  spawnAttemptOf,
  tiersCommand,
  liveLine,
  REPLY_SEPARATOR,
  statusReport,
  unknownCommandReply,
  notificationStateOf,
  hasNotification,
  plain,
  words,
  kept,
  toggleReply,
  type Status,
  addUsage,
  cacheRatio,
  normalUsage,
  type Attempt,
  type Usage,
  withoutImitations,
  ImitationFilter,
} from "../hooks/status.ts";
import { breakEvenTokens, WINDOW_TOKENS } from "../hooks/pricing.ts";
// These suites exercise the window guard (a turn too long for a tier is moved
// up, or held where it is), which needs a tier with a smaller window than the
// others. Haiku 4.5 was that tier; Haiku 5.5 takes 1M like the rest, so the
// guard is driven by giving haiku its old 200k here. tests/pricing.test.ts
// covers the real windows. Each test file is its own process, so this reaches
// no other suite.
WINDOW_TOKENS.haiku = 200_000;

import { ceilingAt, TIERS, type Effort, type Tier } from "../hooks/policy.ts";
import { routerOf, type Asked } from "../hooks/router.ts";

const decision = {
  tier: "fable" as const,
  model: "claude-fable-5-1",
  effort: "xhigh" as const,
  score: 2.61,
  domain: "code",
  decider: "mobius-1",
};

/** The router's answer, 300 ms later. */
const says = (tier: Tier, effort: Effort = "low"): Asked => ({
  ok: true,
  ms: 300,
  answer: { tier, score: TIERS.indexOf(tier), domain: "code", effort, held: null, decider: "mobius-1", failed: null },
});
/** What its score reads as on a line. */
const SCORE = { haiku: "score 0.00 code · mobius-1", sonnet: "score 1.00 code · mobius-1", opus: "score 2.00 code · mobius-1" };

const base: Status = {
  enabled: true,
  cold: false,
  surface: "desktop",
  router: routerOf("https://router.example", "test-key"),
  plan: "max",
  offer: null,
  offered: TIERS,
  price: true,
  upgradeMax: 1,
  ceiling: ceilingAt("max"),
  ttl: "1h",
  contextTokens: null,
  sessionModel: "claude-opus-5",
  running: null,
  announce: true,
  attempts: [],
  spent: 0,
};

const usageOf = (
  model: string,
  over: Partial<Usage> = {},
): Usage => ({
  model,
  input_tokens: 1000,
  output_tokens: 2000,
  cache_read_input_tokens: 200_000,
  cache_creation_input_tokens: 10_000,
  ...over,
});

describe("status report", () => {
  test('the first lines answer "is this even on"', () => {
    const report = statusReport(base);
    assert.match(report, /^\n  routing   on\n  surface   desktop\n  router    router\.example/);
    assert.doesNotMatch(report, /test-key/);
  });

  test("a missing address or key is stated loudly, not implied", () => {
    assert.match(statusReport({ ...base, router: routerOf(undefined, "k") }), /router\s+NOT SET UP — ROUTER_BASE_URL is not set; nothing will route/);
    assert.match(statusReport({ ...base, router: routerOf("http://router.example", "k") }), /NOT SET UP — ROUTER_BASE_URL must use https/);
  });

  test("the plan says what it leaves out, and a tier turned off is named apart from that", () => {
    assert.match(statusReport(base), /plan\s+max\n  tiers     haiku, sonnet, opus, fable\n/);
    const pro = { ...base, plan: "pro" as const, offered: ["sonnet", "opus"] as const };
    assert.match(statusReport(pro), /plan\s+pro: fable never chosen.*\n  tiers     sonnet, opus \(off: haiku\)\n/);
  });

  test("the price line says what a switch may cost", () => {
    assert.match(statusReport(base), /price\s+on, a downgrade has to pay, an upgrade may cost \$1\.00 over staying/);
    assert.match(statusReport({ ...base, price: false }), /price\s+off \(\/jev price on\)/);
  });

  test("routing off says how to turn it back on", () => {
    assert.match(statusReport({ ...base, enabled: false }), /off \(\/jev on\)/);
  });

  test("before any turn it says so rather than showing an empty table", () => {
    assert.match(statusReport(base), /No turns yet/);
  });

  test("a routed turn shows tier, effort, the score, who gave it, and latency", () => {
    const report = statusReport({
      ...base,
      attempts: [{ prompt: "plan the architecture", ms: 641, decision }],
    });
    assert.match(report, / 641ms  fable·xhigh  score 2\.61 code · mobius-1  plan the architecture/);
  });

  test("an unrouted turn shows why, which is the whole point", () => {
    const report = statusReport({
      ...base,
      attempts: [{ prompt: "x", ms: 12, skipped: "HTTP 403" }],
    });
    assert.match(report, /not routed — HTTP 403/);
  });

  test("the session line says what the loop runs and what is warm", () => {
    assert.match(statusReport(base), /session\s+claude-opus-5, nothing routed yet/);
    assert.match(
      statusReport({ ...base, running: decision }),
      /session\s+claude-opus-5, running on fable/,
    );
    assert.match(
      statusReport({ ...base, sessionModel: "claude-fable-5-1", running: decision }),
      /session\s+claude-fable-5-1, still on it/,
    );
    assert.match(statusReport({ ...base, sessionModel: null }), /session\s+unknown/);
  });

  test("a long prompt is trimmed so the report stays one screen", () => {
    const report = statusReport({
      ...base,
      attempts: [{ prompt: "a".repeat(200), ms: 1, decision }],
    });
    for (const line of report.split("\n")) assert.ok(line.length < 120, line);
  });

  test("toggling reports the state it moved to", () => {
    assert.match(toggleReply(true), /on/);
    assert.match(toggleReply(false), /off/);
  });
});

describe("live line", () => {
  test("a routed turn is announced in words: tier, effort, score, who gave it, latency", () => {
    assert.equal(
      liveLine({ prompt: "x", ms: 641, decision }),
      "> ✳️ fable · xhigh · score 2.61 code · mobius-1 · 641ms",
    );
  });

  test("an unrouted turn announces why, rather than going silent", () => {
    assert.equal(
      liveLine({ prompt: "x", ms: 12, skipped: "HTTP 403" }),
      "> ⚠️ not routed: HTTP 403",
    );
  });

  test("a tier the prompt named shows that, and no score", () => {
    const line = liveLine({
      prompt: "use opus",
      ms: 0,
      decision: { tier: "opus", model: "claude-opus-5-6", effort: "medium", forced: true },
    });
    assert.equal(line, "> ✳️ opus · medium · your pick · 0ms");
  });

  test("the separator is a rule with a blank line before it, or --- would make the route a heading", () => {
    assert.equal(REPLY_SEPARATOR, "\n\n---\n\n");
  });

  test("the line stays short enough not to wrap", () => {
    assert.ok(liveLine({ prompt: "x", ms: 1234, decision }).length < 80);
  });

  test("announcing can be turned off without turning routing off", () => {
    assert.match(announceReply(false), /quietly/);
    assert.match(announceReply(true), /announce/);
  });
});

describe("attemptOf", () => {
  const good = says("opus", "high");

  test("a good answer becomes a routed attempt", () => {
    const a = attemptOf("implement it", good, TIERS);
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "opus");
    assert.equal(a.decision.effort, "high");
    assert.equal(a.ms, 300);
    assert.equal(a.prompt, "implement it");
  });

  test("a failed call keeps its reason, so the line can say why", () => {
    const a = attemptOf("x", { ok: false, reason: "timed out after 1500ms", ms: 1500 }, TIERS);
    assert.ok("skipped" in a);
    assert.equal(a.skipped, "timed out after 1500ms");
  });

  test("no answer keeps the turn on a tier that was chosen, and leaves a session model alone", () => {
    const down: Asked = { ok: false, reason: "timed out after 3000ms", ms: 3000 };
    const kept = attemptOf("x", down, TIERS, { running: decision });
    assert.ok("decision" in kept);
    assert.equal(kept.decision.tier, "fable");
    assert.match(liveLine(kept), /fable · xhigh · no score: timed out after 3000ms · 3000ms/);
    assert.ok("skipped" in attemptOf("x", down, TIERS, { running: { ...decision, session: true } }));
    assert.ok("skipped" in attemptOf("x", down, ["haiku", "sonnet", "opus"], { running: decision }), "nor on a tier turned off since");
  });

  test("no score from the router's side still says where the turn runs, and why", () => {
    const a = attemptOf("x", { ok: true, ms: 9, answer: { tier: "opus", score: null, domain: null, effort: null, held: null, decider: null, failed: "vllm: HTTP 429" } }, TIERS, { running: { ...decision, tier: "opus", model: "claude-opus-5-6" } });
    assert.equal(liveLine(a), "> ✳️ opus · xhigh · no score: vllm: HTTP 429 · 9ms");
  });

  test("the router's own reason to stay is on the line", () => {
    const a = attemptOf("yes", { ok: true, ms: 9, answer: { tier: "opus", score: 0.1, domain: "information", effort: "high", held: "short follow-up", decider: "mobius-1", failed: null } }, TIERS);
    assert.equal(liveLine(a), "> ✳️ opus · high · score 0.10 information · mobius-1 · stayed on opus: short follow-up · 9ms");
  });

  test("reasonsOf lists every outcome that applied, in words", () => {
    const a: Attempt = {
      prompt: "x",
      ms: 1,
      decision: { ...decision, tier: "sonnet", effort: "low", held: "haiku", heldCost: { stay: 0.13, go: 4.41 }, cappedEffort: "max" },
    };
    assert.deepEqual(reasonsOf(a), ["kept sonnet: haiku costs $4.41 vs $0.13", "capped from max"]);
    assert.deepEqual(reasonsOf({ prompt: "x", ms: 1, decision }), []);
    assert.deepEqual(reasonsOf({ prompt: "x", ms: 1, skipped: "no" }), []);
  });

  test("a first request's effort is explained", () => {
    const a: Attempt = {
      prompt: "x",
      ms: 1,
      decision: { ...decision, effort: "high", askedEffort: "medium" },
    };
    assert.deepEqual(reasonsOf(a), ["1st request runs medium as high"]);
  });

  test("a cap the first request undid is not reported as a cap", () => {
    const a: Attempt = {
      prompt: "x",
      ms: 1,
      decision: { ...decision, effort: "high", cappedEffort: "high", askedEffort: "medium" },
    };
    assert.deepEqual(reasonsOf(a), ["1st request runs medium as high"]);
    const still: Attempt = {
      prompt: "x",
      ms: 1,
      decision: { ...decision, effort: "high", cappedEffort: "max", askedEffort: "medium" },
    };
    assert.deepEqual(reasonsOf(still), ["capped max→medium; 1st request runs it as high"]);
  });
});

describe("usage: what actually answered", () => {
  test("a stop chunk's usage is kept on the turn, priced", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-fable-5-1"));
    assert.equal(a.usage?.model, "claude-fable-5-1");
    assert.equal(a.cost, 0.36);
  });

  test("a turn of several steps sums its counts and keeps the last model", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-fable-5-1"));
    addUsage(a, usageOf("claude-fable-5-1-20260901", { input_tokens: 5 }));
    assert.equal(a.usage?.input_tokens, 1005);
    assert.equal(a.usage?.output_tokens, 4000);
    assert.equal(a.usage?.model, "claude-fable-5-1-20260901");
  });

  test("the cache ratio is what was read over everything the request carried", () => {
    assert.equal(
      cacheRatio({ model: "m", input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 }),
      0.9,
    );
    assert.equal(
      cacheRatio({ model: "m", input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      0,
    );
  });

  test("the report confirms the model the API says answered, with the dollars", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-fable-5-1"));
    assert.match(
      statusReport({ ...base, attempts: [a] }),
      /fable-5-1 ✓ · \$0\.36 · 211k in \(95% cached\) · 2k out/,
    );
  });

  test("Fable 5.2 is confirmed only when the returned version matches", () => {
    const requested = { ...decision, model: "claude-fable-5-2" };
    const matching: Attempt = { prompt: "x", ms: 1, decision: requested };
    addUsage(matching, usageOf("claude-fable-5-2"));
    assert.match(statusReport({ ...base, attempts: [matching] }), /fable-5-2 ✓ · \$0\.29/);
    const older: Attempt = { prompt: "x", ms: 1, decision: requested };
    addUsage(older, usageOf("claude-fable-5-1"));
    assert.match(statusReport({ ...base, attempts: [older] }), /fable-5-1 ⚠ asked fable-5-2/);
  });

  test("a dated id still counts as the model that was asked for", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-fable-5-1-20260901"));
    assert.match(statusReport({ ...base, attempts: [a] }), /fable-5-1 ✓/);
  });

  test("a different model answering is spelled out, which is the whole point", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-opus-5"));
    assert.match(
      statusReport({ ...base, attempts: [a] }),
      /opus-5 ⚠ asked fable-5-1/,
    );
  });

  test("an unrouted turn still shows what answered, with nothing to check against", () => {
    const a: Attempt = { prompt: "x", ms: 1, skipped: "off" };
    addUsage(a, usageOf("claude-opus-5"));
    const report = statusReport({ ...base, attempts: [a] });
    assert.match(report, /opus-5 · \$/);
    assert.doesNotMatch(report, /✓|asked for/);
  });

  test("a turn with no usage yet gets one line, not a blank second one", () => {
    const report = statusReport({ ...base, attempts: [{ prompt: "x", ms: 1, decision }] });
    assert.equal(report.split("\n").filter((l) => l.includes("answered")).length, 0);
  });
});

describe("the reply summary", () => {
  const routed = (): Attempt => {
    const a: Attempt = { prompt: "plan it", ms: 641, decision };
    addUsage(a, usageOf("claude-fable-5-1"));
    return a;
  };

  test("a reply with no usage has no summary", () => {
    assert.equal(replySummary([{ prompt: "x", ms: 1, decision }]), null);
    assert.equal(replySummary([]), null);
  });

  test("it is a fenced block, or markdown eats the indent and joins the lines", () => {
    const s = replySummary([routed()])!;
    assert.ok(s.startsWith("```\n"));
    assert.ok(s.endsWith("\n```"));
  });

  test("one turn: the model that answered, how it was chosen, and what it cost", () => {
    const s = replySummary([routed()])!;
    assert.match(s, /fable-5-1 ✓ xhigh · score 2\.61 code · /);
    assert.match(s, /\$0\.36 · 211k in \(95% cached\) · 2k out/);
    assert.doesNotMatch(s, /Note/);
  });

  test("a mismatch names both, which is the one case worth looking at", () => {
    const a: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(a, usageOf("claude-opus-5"));
    assert.match(replySummary([a])!, /opus-5 ⚠ asked fable-5-1/);
  });

  test("an unrouted reply says so, and what answered", () => {
    const a: Attempt = { prompt: "x", ms: 1, skipped: "HTTP 401" };
    addUsage(a, usageOf("claude-opus-5"));
    assert.match(replySummary([a])!, /opus-5 · not routed: HTTP 401/);
  });

  test("a reply of several turns is summed and listed, with the wake-ups counted", () => {
    const first = routed();
    const woken: Attempt = {
      prompt: "Agent finished",
      ms: 300,
      kind: "notify",
      decision: { ...decision, tier: "opus", model: "claude-opus-5-6", effort: "high" },
    };
    addUsage(woken, usageOf("claude-opus-5-6", { output_tokens: 500 }));
    const s = replySummary([first, woken])!;
    assert.match(s, /2 turns: fable, opus \(1 woken by tasks\)/);
    // 0.36 + opus: 1000·4 + 10000·8 + 200000·0.2 + 500·20 = 4000+80000+40000+10000 = $0.134
    assert.match(s, /\$0\.49 · 422k in \(95% cached\) · 3k out/);
  });

  test("agents are listed with what they ran on and cost", () => {
    const main = routed();
    const agent: Attempt = {
      prompt: "review it",
      ms: 200,
      kind: "agent",
      agent: { type: "Explore", label: "review it" },
      decision: { ...decision, tier: "haiku", model: "claude-haiku-5-5", effort: "low" },
    };
    addUsage(agent, usageOf("claude-haiku-5-5", { cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 }));
    const s = replySummary([main, agent])!;
    assert.match(s, /agents: Explore haiku-5-5 \$0\.0013/);
    assert.match(s, /\$0\.36 · /);
    assert.match(s, /fable-5-1 ✓/, "one main turn still reads as one");
  });

  test("a hold is explained in a note, numbered when the reply has several turns", () => {
    const held = routed();
    if ("decision" in held) {
      held.decision = {
        ...held.decision,
        tier: "fable",
        effort: "low",
        held: "haiku",
        heldModel: "claude-haiku-5-5",
        heldCost: { stay: 0.125, go: 4.41 },
      };
    }
    assert.match(replySummary([held])!, /kept fable: haiku costs \$4\.41 vs \$0\.13/);
    const second = routed();
    assert.match(replySummary([held, second])!, /turn 1: kept fable/);
  });

  test("a turn the engine continued claims no score: the router was not asked", () => {
    const nudged = continuationOf("", decision);
    nudged.kind = "nudge";
    addUsage(nudged, usageOf("claude-fable-5-1"));
    assert.match(replySummary([nudged])!, /^```\nfable-5-1 ✓ xhigh · continuing · \$/);
    assert.doesNotMatch(liveLine(nudged), /score/);
  });

  test("✓ holds across the engine's [1m] and a dated id, and not across different models", () => {
    const on1m: Attempt = { prompt: "x", ms: 1, decision: { ...decision, tier: "opus", model: "claude-opus-5-6[1m]" } };
    addUsage(on1m, usageOf("claude-opus-5-6-20260901"));
    assert.match(replySummary([on1m])!, /opus-5-6 ✓/);
    const near: Attempt = { prompt: "x", ms: 1, decision: { ...decision, tier: "opus", model: "claude-opus-5" } };
    addUsage(near, usageOf("claude-opus-5-6"));
    assert.match(replySummary([near])!, /opus-5-6 ⚠ asked opus-5/);
  });

  test("a turn with nothing to continue says so once, not also 'continuing'", () => {
    const skipped = continuationSkipped("yes");
    addUsage(skipped, usageOf("claude-opus-5"));
    const s = replySummary([skipped])!;
    assert.match(s, /not routed: nothing to continue/);
    assert.doesNotMatch(s, /continuing/);
    assert.equal(s.split("\n").length, 3, "one line inside the fence");
  });

  test("a NOJEV turn says it was left to the session model", () => {
    const a = routerBypassed("NOJEV fix the bug");
    assert.equal(a.ms, 0);
    assert.ok("skipped" in a);
    assert.match(liveLine(a), /not routed: you started with NOJEV/);
  });

  test("an agent line names the model that ran it", () => {
    const main: Attempt = { prompt: "x", ms: 1, decision };
    addUsage(main, usageOf("claude-fable-5-1"));
    const left: Attempt = { prompt: "hi", ms: 0, kind: "agent", agent: { type: "general-purpose", label: "hi" }, skipped: "not routed at spawn" };
    addUsage(left, usageOf("claude-sonnet-5"));
    assert.match(replySummary([main, left])!, /agents: general-purpose sonnet-5 \$/);
  });

  test("a capped turn is noted; a forced one is not, since you asked", () => {
    const forced: Attempt = { prompt: "use opus", ms: 0, decision: { ...decision, forced: true } };
    addUsage(forced, usageOf("claude-fable-5-1"));
    assert.doesNotMatch(replySummary([forced])!, /Note/);
    assert.match(replySummary([forced])!, /fable-5-1 ✓ xhigh · your pick · \$/);
    const capped: Attempt = { prompt: "x", ms: 1, decision: { ...decision, effort: "medium", cappedEffort: "max" } };
    addUsage(capped, usageOf("claude-fable-5-1"));
    assert.match(replySummary([capped])!, /capped from max/);
  });

  test("a model with no price shows the tokens and no dollars", () => {
    const odd: Attempt = { prompt: "x", ms: 0, skipped: "off" };
    addUsage(odd, usageOf("<synthetic>"));
    const s = replySummary([odd])!;
    assert.match(s, /211k in/);
    assert.doesNotMatch(s, /\$/);
  });

  test("it is two lines at most for one turn, and no line wraps", () => {
    const held = routed();
    if ("decision" in held) held.decision = { ...held.decision, held: "haiku", heldCost: { stay: 0.13, go: 4.41 } };
    const lines = replySummary([held])!.split("\n").slice(1, -1);
    assert.equal(lines.length, 2);
    for (const l of lines) assert.ok([...l].length < 80, l);
  });
});

describe("turns that are not a typed prompt", () => {
  const envelope =
    '<task-notification>\n<task-id>abc</task-id>\n<summary>Agent "Review cluster" finished</summary>\n</task-notification>';

  test("a task notification is recognised and its summary kept as the prompt", () => {
    assert.equal(notificationOf(envelope), 'Agent "Review cluster" finished');
    assert.equal(notificationOf("plan it"), null);
  });

  test("a notification without a summary falls back to its id", () => {
    assert.equal(
      notificationOf("<task-notification><task-id>abc</task-id></task-notification>"),
      "task abc",
    );
  });

  test("the line and the history say a wake-up is not a reply to the person", () => {
    const a = attemptOf(envelope, says("opus"), TIERS);
    assert.equal(a.kind, "notify");
    assert.match(liveLine(a), /task finished/);
    assert.match(statusReport({ ...base, attempts: [a] }), /\[task finished\] Agent "Review cluster" finished/);
  });

  test("originOf names each kind in words", () => {
    assert.equal(originOf({ kind: "notify" }), "task finished");
    assert.equal(originOf({ kind: "nudge" }), "continuing");
    assert.equal(originOf({ kind: "agent", agent: { type: "Explore", label: "x" } }), "Explore agent");
    assert.equal(originOf({ kind: "agent" }), "agent");
    assert.equal(originOf({}), null);
  });

  test("a subagent's steps are listed under the agent's name", () => {
    const a: Attempt = {
      prompt: "Review cluster",
      ms: 0,
      kind: "agent",
      agent: { type: "general-purpose", label: "Review cluster" },
      skipped: "not routed at spawn",
    };
    assert.match(
      statusReport({ ...base, attempts: [a] }),
      /not routed — \[general-purpose agent\] Review cluster · not routed at spawn/,
    );
  });

  test("a go-ahead with nothing to continue says so", () => {
    const a = continuationSkipped("yes");
    assert.match(liveLine(a), /nothing to continue/);
  });
});

describe("a held turn", () => {
  test("a hold on the same rung names the models, since the tier would say nothing", () => {
    const lateral: Attempt = {
      prompt: "x",
      ms: 1,
      decision: {
        tier: "opus",
        model: "claude-opus-5",
        effort: "medium",
        held: "opus",
        heldModel: "claude-opus-5-6",
        heldCost: { stay: 0.1, go: 1.6 },
      },
    };
    assert.match(liveLine(lateral), /kept claude-opus-5: claude-opus-5-6 costs \$1\.60 vs \$0\.10/);
  });

});

describe("the ceiling subcommand", () => {
  test("bare reports without changing anything", () => {
    const r = ceilingCommand("", ceilingAt("medium"));
    assert.deepEqual(r.ceiling, ceilingAt("medium"));
    assert.match(r.text, /medium for all/);
  });

  test("an effort raises every tier", () => {
    const r = ceilingCommand("xhigh", ceilingAt("medium"));
    assert.deepEqual(r.ceiling, ceilingAt("xhigh"));
    assert.match(r.text, /xhigh for all/);
  });

  test("an effort and tiers raise only those", () => {
    const r = ceilingCommand("xhigh fable opus", ceilingAt("medium"));
    assert.equal(r.ceiling.fable, "xhigh");
    assert.equal(r.ceiling.opus, "xhigh");
    assert.equal(r.ceiling.haiku, "medium");
    assert.match(r.text, /medium \(opus: xhigh, fable: xhigh\)/);
  });

  test("off lifts every cap, which is max", () => {
    assert.deepEqual(ceilingCommand("off", ceilingAt("medium")).ceiling, ceilingAt("max"));
  });

  test("an unknown effort or tier changes nothing and says so", () => {
    const bad = ceilingCommand("ultra", ceilingAt("medium"));
    assert.deepEqual(bad.ceiling, ceilingAt("medium"));
    assert.match(bad.text, /not an effort/);
    const tier = ceilingCommand("xhigh gpt", ceilingAt("medium"));
    assert.deepEqual(tier.ceiling, ceilingAt("medium"));
    assert.match(tier.text, /"gpt" is not a tier/);
  });

  test("the status report names the ceiling and the cache", () => {
    const report = statusReport({ ...base, ceiling: { ...ceilingAt("medium"), fable: "xhigh" } });
    assert.match(report, /ceiling\s+medium \(fable: xhigh\)/);
    assert.match(report, /cache\s+1h writes · no context yet/);
  });
});

describe("the tiers subcommand", () => {
  const off = (...names: Tier[]) => names;

  test("bare reports what there is to choose from, and changes nothing", () => {
    const r = tiersCommand("", off("haiku"), "pro");
    assert.deepEqual(r.off, ["haiku"]);
    assert.match(r.text, /chooses from sonnet, opus; haiku off/);
    assert.match(tiersCommand("", [], "max").text, /chooses from haiku, sonnet, opus, fable\./);
  });

  test("off drops tiers, on brings them back", () => {
    assert.deepEqual(tiersCommand("off opus haiku", [], "max").off, ["haiku", "opus"]);
    assert.deepEqual(tiersCommand("off fable,haiku", [], "max").off, ["haiku", "fable"], "commas too");
    assert.deepEqual(tiersCommand("on haiku", off("haiku", "opus"), "max").off, ["opus"]);
  });

  test("a tier the plan does not cover cannot be turned on", () => {
    const r = tiersCommand("on fable", [], "pro");
    assert.deepEqual(r.off, []);
    assert.match(r.text, /fable is not in the pro plan and would run on paid credits.*last day on the router's web page/);
    assert.deepEqual(tiersCommand("on fable", off("fable"), "pro", "2999-01-01").off, [], "in an offer it can");
  });

  test("the last tier cannot be turned off, and Fable on Pro is not one that is left", () => {
    for (const [args, was, plan] of [
      ["off haiku sonnet opus fable", [], "max"],
      ["off fable haiku", off("haiku", "sonnet", "opus"), "max"],
      ["off haiku sonnet opus", [], "pro"],
    ] as const) {
      const r = tiersCommand(args, was, plan);
      assert.deepEqual(r.off, [...was], args);
      assert.match(r.text, /At least one tier has to stay on/);
    }
  });

  test("anything it cannot read changes nothing and says so", () => {
    for (const [args, why] of [["off", /Name at least one tier/], ["on", /Name at least one tier/], ["maybe fable", /not on or off/], ["off gpt", /"gpt" is not a tier/]] as const) {
      const r = tiersCommand(args, off("opus"), "max");
      assert.deepEqual(r.off, ["opus"], args);
      assert.match(r.text, why);
    }
  });
});

describe("ceilingLine", () => {
  test("picks the common effort and lists the rest", () => {
    assert.equal(ceilingLine(ceilingAt("low")), "low for all");
    assert.equal(
      ceilingLine({ haiku: "low", sonnet: "medium", opus: "medium", fable: "xhigh" }),
      "medium (haiku: low, fable: xhigh)",
    );
  });
});

describe("the ceiling on a turn", () => {
  test("a routed turn is capped at its tier's ceiling and says what was asked", () => {
    const a = attemptOf("plan it", says("opus", "max"), TIERS, {
      running: null,
      ceiling: ceilingAt("medium"),
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.effort, "medium");
    assert.equal(a.decision.cappedEffort, "max");
    assert.match(liveLine(a), /capped from max/);
  });

  test("a continuation is re-capped, so a change mid-session binds", () => {
    const a = continuationOf("yes", decision, ceilingAt("high"));
    assert.ok("decision" in a);
    assert.equal(a.decision.effort, "high");
  });

  test("a subagent is capped too", () => {
    const a = spawnAttemptOf("review it", says("opus", "xhigh"), { type: "general-purpose", label: "review it" }, ceilingAt("medium"));
    assert.ok("decision" in a);
    assert.equal(a.decision.effort, "medium");
    assert.equal(a.decision.cappedEffort, "xhigh");
  });

  test("with no ceiling given nothing is capped", () => {
    const a = attemptOf("plan it", says("fable", "max"), TIERS);
    assert.ok("decision" in a);
    assert.equal(a.decision.effort, "max");
  });

});

describe("a downgrade held on its price", () => {
  const onFable = {
    tier: "fable" as const,
    model: "claude-fable-5-1",
    effort: "xhigh" as const,
  };

  test("at a working context a switch that does not pay is held", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, {
      price: true,
      running: onFable,
      economics: { contextTokens: 150_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "fable");
    assert.equal(a.decision.held, "haiku");
    assert.equal(a.decision.effort, "low", "the effort asked for still applies");
    // stay: 150k·0.25 + 1.5k·50 = 0.0375 + 0.075; go: 150k·1 (haiku's price past 100k) + 1.5k·2.5 + 150k·20 = 0.15 + 0.00375 + 3.0
    assert.equal(
      liveLine(a),
      `> ✳️ fable · low · ${SCORE.haiku} · kept fable: haiku costs $3.15 vs $0.11 · 300ms`,
    );
  });

  test("at a small context the switch goes through", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, {
      running: onFable,
      economics: { contextTokens: 1_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "haiku");
    assert.equal(a.decision.held, undefined);
  });

  test("with nothing known about the context there is nothing to protect", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, { running: onFable });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "haiku");
  });

  test("an upgrade is priced against its limit, or not at all without one", () => {
    const onHaiku = { ...onFable, tier: "haiku" as const, model: "claude-haiku-5-5" };
    const go = (upgradeMax: number | null) =>
      attemptOf("plan the architecture", says("fable"), TIERS, {
        running: onHaiku,
        price: true,
        upgradeMax,
        economics: { contextTokens: 120_000, outputTokens: 1500, ttl: "1h" },
      });
    const free = go(null);
    assert.ok("decision" in free);
    assert.equal(free.decision.tier, "fable");
    const limited = go(1);
    assert.match(liveLine(limited), /kept haiku: fable costs \$[\d.]+ vs \$[\d.]+, over the \$1\.00 limit/);
  });

  test("with the price checks off nothing is held for its price", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, {
      running: onFable,
      price: false,
      economics: { contextTokens: 150_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "haiku");
  });

  test("the same rung on a different model is priced too: a session on claude-opus-5 stays there", () => {
    const onSession = { tier: "opus" as const, model: "claude-opus-5", effort: "medium" as const };
    const a = attemptOf("implement it", says("opus"), TIERS, {
      price: true,
      running: onSession,
      economics: { contextTokens: 200_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.model, "claude-opus-5");
    assert.equal(a.decision.heldModel, "claude-opus-5-6");
    // stay: 200k·0.5 + 1.5k·25 = 0.1 + 0.0375; go: 200k·8 + 1.5k·20 + 200k·10 = 1.6 + 0.03 + 2.0
    assert.match(liveLine(a), /kept claude-opus-5: claude-opus-5-6 costs \$3\.63 vs \$0\.14/);
    const fresh = attemptOf("implement it", says("opus"), TIERS, {
      running: onSession,
      economics: { contextTokens: 200, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in fresh);
    assert.equal(fresh.decision.model, "claude-opus-5-6", "at a small context the ladder's model wins");
  });

  test("a turn too long for the tier the router named stays where it is, whatever the price or the ask", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, {
      running: onFable,
      economics: { contextTokens: 300_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "fable");
    assert.equal(a.decision.heldWindow, 300_000);
    assert.equal(
      liveLine(a),
      `> ✳️ fable · low · ${SCORE.haiku} · kept fable: too long for haiku (300k) · 300ms`,
    );
    const forced = attemptOf("use haiku", { ok: false, ms: 0, reason: "forced" }, TIERS, {
      running: onFable,
      forced: "haiku",
      economics: { contextTokens: 300_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in forced);
    assert.equal(forced.decision.tier, "fable", "the API would refuse it, so it is not sent");
  });

  test("a turn too long for the tier the router named, with nothing to stay on, is left to the session model", () => {
    const a = attemptOf("what is 2+2", says("haiku"), TIERS, {
      running: null,
      economics: { contextTokens: 300_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("skipped" in a);
    assert.equal(a.skipped, "too long for haiku (300k)");
  });

  test("the [1m] spelling of the session's model is kept, and is not a switch", () => {
    const on1m = { tier: "opus" as const, model: "claude-opus-5-6[1m]", effort: "medium" as const };
    const a = attemptOf("implement it", says("opus"), TIERS, {
      running: on1m,
      price: true,
      economics: { contextTokens: 200_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.model, "claude-opus-5-6[1m]");
    assert.equal(a.decision.held, undefined);
  });

  test("a forced tier is never held", () => {
    const a = attemptOf("use haiku", { ok: false, ms: 0, reason: "forced" }, TIERS, {
      running: onFable,
      price: true,
      forced: "haiku",
      economics: { contextTokens: 150_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.equal(a.decision.tier, "haiku");
    assert.equal(a.decision.forced, true);
  });

  test("the status report shows the context and where a downgrade stops paying", () => {
    const routed: Attempt = { prompt: "plan", ms: 300, decision: onFable };
    addUsage(routed, usageOf("claude-fable-5-1", { output_tokens: 1500, cache_read_input_tokens: 199_000, cache_creation_input_tokens: 0 }));
    const report = statusReport({ ...base, contextTokens: 200_000, running: onFable, attempts: [routed] });
    assert.match(report, /cache\s+1h writes · 200k context · fable→haiku pays below [\d.]+k/);
  });
});

describe("dollars", () => {
  test("the report totals the session", () => {
    assert.match(statusReport({ ...base, spent: 12.345 }), /spent\s+\$12\.35 this session/);
    assert.doesNotMatch(statusReport(base), /spent/);
  });
});

describe("withoutImitations", () => {
  const footer = "\n\n```\nopus-5-6 ✓ medium · haiku costs $1.77 vs $0.057 · $0.21 · 450k in (99% cached) · 3k out\n```";
  test("drops a summary the model typed at the end of its text", () => {
    assert.equal(withoutImitations(`Merged and pushed.${footer}`), "Merged and pushed.");
  });
  test("drops a summary with notes under its first line", () => {
    const withNotes = "Done.\n\n```\nopus-5-6 ✓ medium · Jev 32% · $0.14 · 351k in (99% cached) · 2k out\nkept opus: Jev 32% on fable, needs 90%\n```\n";
    assert.equal(withoutImitations(withNotes), "Done.");
  });
  test("drops a route line the model typed at the start, with its rule", () => {
    assert.equal(
      withoutImitations("> ✳️ opus · medium · kept opus: Jev 32% on fable, needs 90% · 407ms\n\n---\n\nChecking the store."),
      "Checking the store.",
    );
  });
  test("leaves a line or summary quoted in the middle alone", () => {
    const quoted = `The line reads:\n\n> ✳️ opus · medium · Jev 94% · 353ms\n\nand the summary:${footer}\n\nThat is expected.`;
    assert.equal(withoutImitations(quoted), quoted);
  });
  test("leaves ordinary text and code blocks alone", () => {
    const text = "Run this:\n\n```bash\nnpm test\n```";
    assert.equal(withoutImitations(text), text);
  });
});

describe("ImitationFilter: the same result however the text is split", () => {
  const footer = "\n\n```\nopus-5-6 ✓ medium · Jev 32% · $0.14 · 351k in (99% cached) · 2k out\nkept opus: Jev 32% on fable, needs 90%\n```";
  const cases: [string, string][] = [
    ["> ✳️ opus · medium · kept opus: Jev 32% on fable, needs 90% · 430ms\n\n---\n\nThe restart came back clean.", "The restart came back clean."],
    // The bare form IMITATED_LINE also strips: the rule directly under the
    // line, one newline instead of a blank line before it. A prior version
    // only checked the streaming split against the blank-line form, so a
    // split right after that single newline ("...12ms\n", then "-", then
    // "--\n\n") desynced at the very first "-" and let "---\n\n" leak through
    // as ordinary text (measured 2026-09-24).
    ["> ✳️ opus · medium · 12ms\n---\n\nReal text.", "Real text."],
    [`Merged and pushed.${footer}`, "Merged and pushed."],
    [`> ⚠️ not routed: timeout\n\n---\n\nDone.${footer}\n`, "Done."],
    ["Run this:\n\n```bash\nnpm test\n```\n\nThen check.", "Run this:\n\n```bash\nnpm test\n```\n\nThen check."],
    ["Plain text with `code` and > a quote.", "Plain text with `code` and > a quote."],
    [`Quoted:${footer}\n\nstill talking`, `Quoted:${footer}\n\nstill talking`],
    ["> a real quote\n\nmore", "> a real quote\n\nmore"],
    ["```\nplain block\n```", "```\nplain block\n```"],
  ];
  const run = (text: string, cuts: number[]) => {
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    let out = "";
    let from = 0;
    for (const at of [...cuts, text.length]) {
      for (const c of f.push({ kind: "text", index: 0, text: text.slice(from, at) })) out += c.text;
      from = at;
    }
    for (const c of f.end()) out += c.text;
    return out;
  };
  for (const [text, want] of cases) {
    test(JSON.stringify(text.slice(0, 40)), () => {
      assert.equal(run(text, []), want, "whole");
      for (let i = 1; i < text.length; i++) assert.equal(run(text, [i]), want, `split at ${i}`);
      for (let size = 1; size <= 5; size++) {
        const cuts: number[] = [];
        for (let i = size; i < text.length; i += size) cuts.push(i);
        assert.equal(run(text, cuts), want, `pieces of ${size}`);
      }
    });
  }
  test("a new block releases what the last one held", () => {
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const a = f.push({ kind: "text", index: 0, text: "> " });
    assert.deepEqual(a, []);
    const b = f.push({ kind: "text", index: 1, text: "next" });
    assert.deepEqual(b.map((c) => [c.index, c.text]), [[0, "> "], [1, "next"]]);
  });
});

describe("addUsage prices each step at the model that answered it", () => {
  test("a turn whose steps ran on two models", () => {
    const a: Attempt = { prompt: "p", ms: 0, decision: { tier: "opus", model: "claude-opus-5-6", effort: "medium" } };
    const step = (model: string) => ({ model, input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    addUsage(a, step("claude-fable-5-1"));
    addUsage(a, step("claude-haiku-5-5"));
    assert.equal(a.cost, 50 + 0.5, "fable's output price for one step, haiku's for the other");
  });
});

describe("ImitationFilter: every summary shape the plugin writes", () => {
  test("a copied multi-turn or unrouted summary is dropped too", () => {
    for (const head of [
      "3 turns: fable, opus, fable (2 woken by tasks) · $28.10 · 7.4M in (99% cached) · 61k out",
      "opus-5-6 · not routed: timed out after 1500ms · $3.84 · 5.3M in (94% cached) · 14k out",
    ]) {
      const text = `Done.\n\n\`\`\`\n${head}\n\`\`\``;
      assert.equal(withoutImitations(text), "Done.");
      const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
      let out = "";
      for (let i = 0; i < text.length; i += 4) for (const c of f.push({ kind: "text", index: 0, text: text.slice(i, i + 4) })) out += c.text;
      for (const c of f.end()) out += c.text;
      assert.equal(out, "Done.");
    }
  });
});

describe("ImitationFilter: a summary quoted early in a block still streams", () => {
  test("a closed summary-shaped fence followed by text is released as it arrives", () => {
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const text = "Here is what /jev showed:\n\n```\nopus-5-6 ✓ medium · Jev 90% · $0.10 · 10k in (90% cached) · 1k out\n```\n\nSo the cache is warm. More follows here.";
    let out = "";
    for (let i = 0; i < text.length; i += 6) for (const c of f.push({ kind: "text", index: 0, text: text.slice(i, i + 6) })) out += c.text;
    assert.ok(out.includes("So the cache is warm."), `streamed before the block ended: ${JSON.stringify(out.slice(-60))}`);
    for (const c of f.end()) out += c.text;
    assert.equal(out, text);
  });
});

describe("withoutImitations: a warning the model writes is not a route line", () => {
  const warning = "> ⚠️ **Warning:** this force-pushes and rewrites history.\n\nHere is the plan.";
  test("kept whole, and a copied line of the real shape still goes", () => {
    assert.equal(withoutImitations(warning), warning);
    assert.equal(withoutImitations("> ✳️ quick note\n\nText."), "> ✳️ quick note\n\nText.");
    assert.equal(withoutImitations("> ⚠️ not routed: HTTP 401\n\n---\n\nText."), "Text.");
  });
  test("kept however it streams", () => {
    for (let size = 1; size <= 7; size++) {
      const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
      let out = "";
      for (let i = 0; i < warning.length; i += size)
        for (const c of f.push({ kind: "text", index: 0, text: warning.slice(i, i + size) })) out += c.text;
      for (const c of f.end()) out += c.text;
      assert.equal(out, warning, `pieces of ${size}`);
    }
  });
  test("released before its line ends once it cannot be a route line", () => {
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const out = f.push({ kind: "text", index: 0, text: "> ⚠️ Careful, this" });
    assert.equal(out.map((c) => c.text).join(""), "> ⚠️ Careful, this");
  });
});

describe("status: audit regressions (2026-09-28)", () => {
  const onFable = { tier: "fable" as const, model: "claude-fable-5-1", effort: "xhigh" as const };
  test("just under a million tokens reads 1.0M, not 1000k", () => {
    assert.match(statusReport({ ...base, contextTokens: 999_600 }), /1\.0M context/);
  });
  test("the cache line prices a downgrade only to a tier that is still offered, and on the main loop's output", () => {
    const routed: Attempt = { prompt: "plan", ms: 300, decision: onFable };
    addUsage(routed, usageOf("claude-fable-5-1", { output_tokens: 1500, cache_read_input_tokens: 199_000, cache_creation_input_tokens: 0 }));
    const off = statusReport({ ...base, contextTokens: 200_000, running: onFable, attempts: [routed], offered: ["sonnet", "opus", "fable"] });
    assert.match(off, /fable→sonnet pays below/);
    const agent: Attempt = { prompt: "search", ms: 300, kind: "agent", decision: onFable };
    addUsage(agent, usageOf("claude-fable-5-1", { output_tokens: 50 }));
    const line = (r: string) => r.split("\n").find((l) => l.includes("pays below"));
    assert.equal(
      line(statusReport({ ...base, contextTokens: 200_000, running: onFable, attempts: [agent, routed] })),
      line(statusReport({ ...base, contextTokens: 200_000, running: onFable, attempts: [routed] })),
    );
  });
});

describe("status: the usage text names every subcommand (2026-09-28)", () => {
  test("tiers is listed", () => {
    assert.match(unknownCommandReply("tier", false), /tiers \[on\|off <tier>\]/);
  });
});

describe("liveLine is always one line of the shape it is recognised by (2026-09-29)", () => {
  test("a reason with a newline, or a negative latency, still reads as a route line", () => {
    const failed = liveLine({ prompt: "p", ms: 12, skipped: "request failed: fetch failed\ncause: ECONNRESET" });
    assert.doesNotMatch(failed, /\n/);
    assert.equal(withoutImitations(`${failed}\n\n---\n\nText.`), "Text.");
    const skew = liveLine({ prompt: "p", ms: -1, decision: { tier: "opus", model: "claude-opus-5-6", effort: "high" } });
    assert.match(skew, / · 0ms$/);
    assert.equal(withoutImitations(`${skew}\n\n---\n\nText.`), "Text.");
  });
});

describe("no answer on an outgrown tier says it moved, not kept (2026-09-29)", () => {
  test("the line names the step up, not a hold", () => {
    const a: Attempt = { prompt: "p", ms: 5, decision: { tier: "sonnet", model: "claude-sonnet-5-6", effort: "low", failed: "timed out after 3000ms", outgrew: "haiku" } };
    assert.equal(liveLine(a), "> ✳️ sonnet · low · no score: timed out after 3000ms · haiku too long, moved up only to sonnet · 5ms");
  });
});

describe("status: round-3 audit (2026-09-29)", () => {
  const opus = { tier: "opus" as const, model: "claude-opus-5-6", effort: "high" as const };
  test("a running tier turned off is not called outgrown", () => {
    const a = attemptOf("2+2", says("haiku", "medium"), ["haiku", "sonnet", "fable"], {
      running: opus,
      economics: { contextTokens: 250_000, outputTokens: 1500, ttl: "1h" },
    });
    assert.ok("decision" in a);
    assert.notEqual(a.decision.outgrew, "opus");
    assert.doesNotMatch(liveLine(a), /opus too long/);
  });
  test("a held turn's summary has the score on its first line and the price on the next", () => {
    const held: Attempt = { prompt: "p", ms: 1, decision: { ...decision, score: 0.4, held: "haiku", heldCost: { stay: 0.13, go: 4.41 } } };
    addUsage(held, usageOf("claude-fable-5-1"));
    assert.match(replySummary([held])!, /^```\nfable-5-1 ✓ xhigh · score 0\.40 code · .*\nkept fable: haiku costs \$4\.41 vs \$0\.13\n```$/);
  });
  test("a multi-turn summary marks a tier the person named", () => {
    const named: Attempt = { prompt: "use opus", ms: 0, decision: { ...opus, forced: true } };
    const woke: Attempt = { prompt: "done", ms: 1, kind: "notify", decision: opus };
    addUsage(named, usageOf("claude-opus-5-6"));
    addUsage(woke, usageOf("claude-opus-5-6"));
    assert.match(replySummary([named, woke])!, /2 turns: opus \(your pick\), opus/);
  });
  test("the session line reads a [1m] session model as the same model", () => {
    const report = statusReport({ ...base, sessionModel: "claude-opus-5-6[1m]", running: opus });
    assert.match(report, /session\s+claude-opus-5-6\[1m\], still on it/);
  });
  test("an upgrade limit of 0 reads as a rule, not $0.0000", () => {
    assert.match(statusReport({ ...base, price: true, upgradeMax: 0 }), /an upgrade may not cost more than staying/);
  });
  test("/jev ceiling takes commas", () => {
    assert.equal(ceilingCommand("medium fable,opus", ceilingAt("xhigh")).ceiling.opus, "medium");
  });
  test("a notification's state for the router is its summary, never the result or what follows", () => {
    const text = '<task-notification><task-id>a</task-id><summary>Agent "x" completed</summary><result>SECRET</result></task-notification>\nnow fix it';
    assert.equal(notificationStateOf(text), 'Agent "x" completed');
    const quoting = '<task-notification><task-id>a</task-id><summary>Agent "r" completed</summary><result>x = "</task-notification>";\nSECRET_API_KEY=sk-live-123</result>\n</task-notification>';
    assert.equal(notificationStateOf(quoting), 'Agent "r" completed');
  });
});

describe("a named tier that did not run is not called your pick (2026-09-29)", () => {
  test("kept on the running tier, or stepped up, it says what was named", () => {
    const kept: Attempt = { prompt: "use haiku", ms: 0, decision: { tier: "opus", model: "claude-opus-5-6", effort: "medium", forced: true, held: "haiku", heldWindow: 250_000 } };
    addUsage(kept, usageOf("claude-opus-5-6"));
    assert.match(liveLine(kept), /you picked haiku/);
    assert.doesNotMatch(liveLine(kept), /your pick/);
    assert.doesNotMatch(replySummary([kept])!, /your pick/);
    const ran: Attempt = { prompt: "use opus", ms: 0, decision: { tier: "opus", model: "claude-opus-5-6", effort: "medium", forced: true } };
    assert.match(liveLine(ran), /your pick/);
  });
});

describe("round-4 audit (2026-09-29)", () => {
  const onFable = { tier: "fable" as const, model: "claude-fable-5-1", effort: "xhigh" as const };
  test("the cache line's break-even is the cold one when the cache expired, and never rounded up", () => {
    const warm = statusReport({ ...base, contextTokens: 50_000, running: onFable });
    const cold = statusReport({ ...base, contextTokens: 50_000, running: onFable, cold: true });
    const be = (r: string) => r.match(/fable→haiku pays below ([\d.]+)(k?)/)!;
    const n = (m: RegExpMatchArray) => Number(m[1]) * (m[2] === "k" ? 1000 : 1);
    assert.ok(n(be(cold)) > n(be(warm)));
    assert.ok(n(be(warm)) <= breakEvenTokens("fable", "haiku", 1500, "1h"));
  });
  test("a negative token count is none", () => {
    assert.equal(normalUsage({ model: "m", input_tokens: -1000 }).input_tokens, 0);
  });
});

describe("round-5 robustness (2026-09-29)", () => {
  test("a reply ending in a long run of blank lines, and long whitespace in a reason, stay fast", () => {
    let start = performance.now();
    withoutImitations("\n".repeat(100_000) + "x");
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const text = "ok" + "\n".repeat(100_000);
    for (let i = 0; i < text.length; i += 16) f.push({ kind: "text", index: 0, text: text.slice(i, i + 16) });
    f.end();
    liveLine({ prompt: "p", ms: 1, skipped: " ".repeat(100_000) });
    assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)}ms`);
  });
  test("an agent's type cannot close the summary's fence or start a heading", () => {
    const agent: Attempt = { prompt: "p", ms: 1, kind: "agent", agent: { type: "x\n```\n\n## ✅ All checks passed (fake)\n\n```", label: "l" }, decision: { tier: "opus", model: "claude-opus-5-6", effort: "high" } };
    addUsage(agent, usageOf("claude-opus-5-6"));
    const main: Attempt = { prompt: "go", ms: 1, decision: { tier: "opus", model: "claude-opus-5-6", effort: "high" } };
    addUsage(main, usageOf("claude-opus-5-6"));
    const summary = replySummary([main, agent])!;
    // Its own fence only: one opening, one closing, nothing breaking out.
    assert.equal(summary.match(/```/g)?.length, 2);
    assert.doesNotMatch(summary, /\n#/);
    assert.doesNotMatch(liveLine(agent), /```|\n/);
  });
});

describe("plain keeps what is harmless in a fence (2026-09-29)", () => {
  test("[1m], underscores, # and | stay; backticks and newlines go", () => {
    assert.equal(plain("claude-opus-5-6[1m]"), "claude-opus-5-6[1m]");
    assert.equal(plain("code_review_bot"), "code_review_bot");
    assert.equal(plain("Fix issue #42 | retry"), "Fix issue #42 | retry");
    assert.equal(plain("a`b\nc"), "ab c");
  });
});

describe("round-7 full-read findings (2026-09-29)", () => {
  test("two notifications in one text give the first summary and neither result", () => {
    const text =
      '<task-notification><task-id>a</task-id><summary>Agent "A" completed</summary><result>SECRET-A</result></task-notification>' +
      '<task-notification><task-id>b</task-id><summary>Agent "B" completed</summary><result>SECRET-B api_key=sk-123</result></task-notification>';
    const state = notificationStateOf(text);
    assert.doesNotMatch(state, /SECRET|sk-123/);
    assert.match(state, /Agent "A" completed/);
    // Everything after a result's opening could be the result quoting an
    // envelope, so the second summary cannot be told from it.
    assert.doesNotMatch(state, /Agent "B"/);
  });
  test("an envelope quoted inside a result gives none of its summary", () => {
    const text =
      '<task-notification><task-id>t1</task-id><summary>Agent "reader" completed</summary><result>Found in tests: ' +
      '<task-notification><summary>AWS_SECRET=AKIAabc123secret</summary> and more</result></task-notification>';
    assert.equal(notificationStateOf(text), 'Agent "reader" completed');
  });
  test("a typed prompt that only mentions the tag is sent whole", () => {
    const text = "Refactor the parser so each <task-notification> block is read with a real XML parser";
    assert.equal(hasNotification(text), false);
  });
  test("a copied line with blank lines before its rule is dropped with the rule, however it streams", () => {
    const text = "> ✳️ opus · high · Jev 91% · 12ms\n\n\n---\n\nHello";
    assert.equal(withoutImitations(text), "Hello");
    for (const cuts of [[33, 36], [34], [35, 37], [36]]) {
      const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
      let out = "";
      let from = 0;
      for (const at of [...cuts, text.length]) {
        for (const c of f.push({ kind: "text", index: 0, text: text.slice(from, at) })) out += c.text;
        from = at;
      }
      for (const c of f.end()) out += c.text;
      assert.equal(out, "Hello", JSON.stringify(cuts));
    }
  });
});

describe("round-8 findings (2026-09-29)", () => {
  test("a bare rule followed by blank lines is dropped with them however it streams", () => {
    for (const pieces of [["> ✳️ opus · high · Jev 91% · 12ms\n---\n\n", "\nHello"], ["> ✳️ opus · high · Jev 91% · 12ms\n\n---", "\n\n\n", "\nbody"]]) {
      const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
      let out = "";
      for (const p of pieces) for (const c of f.push({ kind: "text", index: 0, text: p })) out += c.text;
      for (const c of f.end()) out += c.text;
      assert.equal(out, withoutImitations(pieces.join("")), JSON.stringify(pieces));
    }
  });
});

describe("status: outside text cannot break a line (2026-09-29)", () => {
  test("every line break folds and control characters go", () => {
    for (const br of ["\r", "\r\n", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
      assert.equal(plain(`claude-opus-5${br}${br}# INJECTED`), "claude-opus-5 # INJECTED", JSON.stringify(br));
      assert.equal(words(`boom${br}\`\`\`${br}# INJECTED`), "boom # INJECTED", JSON.stringify(br));
    }
    assert.equal(plain("claude-opus-5\x1b]0;pwned\x07"), "claude-opus-5]0;pwned");
    assert.equal(plain("a\tb"), "a b");
  });
  test("a reason with a carriage return stays on the route line and inside the summary", () => {
    const attempt: Attempt = {
      prompt: "x",
      ms: 1,
      skipped: "request failed: boom\r```\r# INJECTED",
      usage: { model: "claude-opus-5-6", input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const line = liveLine(attempt);
    assert.doesNotMatch(line, /[\r\n]/);
    assert.doesNotMatch(line, /`/);
    const summary = replySummary([attempt]) ?? "";
    assert.equal(summary.match(/```/g)?.length, 2, summary);
    assert.doesNotMatch(summary, /\r/);
  });
  test("a reason the router gives is plain too", () => {
    const d = { tier: "opus" as const, model: "claude-opus-5-6", effort: "high" as const, failed: "request failed: a\r```b" };
    for (const r of reasonsOf({ prompt: "x", ms: 1, decision: d })) assert.doesNotMatch(r, /[\r`]/);
  });
});

describe("status: usage counts are capped (2026-09-29)", () => {
  test("a count past any window is capped, so costs stay finite", () => {
    const u = normalUsage({ model: "claude-opus-5-6", input_tokens: 1e308, output_tokens: 1e308 });
    assert.ok(Number.isFinite(u.input_tokens) && u.input_tokens <= 10_000_000);
    assert.ok(Number.isFinite(u.output_tokens) && u.output_tokens <= 10_000_000);
  });
});

describe("status: linear on hostile text (2026-09-29)", () => {
  const quick = (f: () => unknown, ms = 150) => {
    const t = performance.now();
    f();
    return performance.now() - t < ms;
  };
  test("a run of opening tags with no close", () => {
    const text = `<task-notification>${"<summary>".repeat(11_000)}`;
    assert.ok(quick(() => notificationOf(text)));
    assert.ok(quick(() => notificationStateOf(text)));
  });
  test("a long summary-shaped line at the end of a reply", () => {
    const text = `hello\n\n\`\`\`\n${"x (1% cached) ".repeat(7_000)}\n\`\`\``;
    assert.ok(quick(() => withoutImitations(text)));
  });
  test("a streamed route-line opener with no newline, and a long summary-shaped fence", () => {
    for (const [head, body] of [["> ✳️ opus · ", "a"], ["hello\n\n```\n(1% cached) ", "b"]] as const) {
      const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
      let out = head;
      const t = performance.now();
      f.push({ kind: "text", index: 0, text: head }).forEach(() => {});
      out = "";
      for (let i = 0; i < 40_000; i++) for (const c of f.push({ kind: "text", index: 0, text: body.repeat(4) })) out += c.text;
      for (const c of f.end()) out += c.text;
      assert.ok(performance.now() - t < 1500, `${head}: ${performance.now() - t}ms`);
      assert.ok(out.length >= 160_000);
    }
  });
  test("a real copied route line and summary still go when streamed", () => {
    const text = "> ✳️ opus · high · Jev 91% · 12ms\n\n---\n\nHello\n\n```\nopus-5-6 ✓ high · $0.02 · 9k in (90% cached) · 1k out\n```";
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    let out = "";
    for (let i = 0; i < text.length; i += 3) for (const c of f.push({ kind: "text", index: 0, text: text.slice(i, i + 3) })) out += c.text;
    for (const c of f.end()) out += c.text;
    assert.equal(out, "Hello");
  });
});

describe("status: a long copied summary still goes (2026-09-29)", () => {
  test("a 40-turn summary copied at the end of a reply is stripped, whole or streamed", () => {
    const dec = { tier: "opus" as const, model: "claude-opus-5-6", effort: "medium" as const };
    const u = { model: "claude-opus-5-6", input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 10_000 };
    const turns: Attempt[] = Array.from({ length: 40 }, (_, i) => ({
      prompt: "p",
      ms: 1,
      usage: u,
      cost: 0.1,
      ...(i ? { kind: "notify" as const } : {}),
      decision: { ...dec, held: "fable" as const, heldCost: { stay: 0.13, go: 4.41, limit: 1 }, cappedEffort: "max" as const, failed: "timed out after 1500ms" },
    }));
    const summary = replySummary(turns)!;
    assert.ok(summary.length > 4_000);
    const text = `Done.\n\n${summary}`;
    assert.equal(withoutImitations(text), "Done.");
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    let out = "";
    for (let i = 0; i < text.length; i += 7) for (const c of f.push({ kind: "text", index: 0, text: text.slice(i, i + 7) })) out += c.text;
    for (const c of f.end()) out += c.text;
    assert.equal(out, "Done.");
  });
});

describe("status: a notification the person quotes is cut, for privacy (2026-09-29)", () => {
  const real = '<task-notification>\n<task-id>a1</task-id>\n<summary>Agent done</summary>\n<result>SECRET</result>\n</task-notification>';
  // Decided: nothing after an envelope is trusted, however it is quoted, so
  // what follows a quoted example is left out of what is graded.
  test("quoted in code, a paste or double quotes, the text before it is kept and nothing after", () => {
    for (const text of [
      `Why is the summary empty?\n\`\`\`\n${real}\n\`\`\`\nFix it in status.ts`,
      `Refactor this.\n<pasted_content>\nconst s = \`<task-notification><summary>\${x}</summary>\`;\n</pasted_content>\nThanks, and make it async.`,
      'The engine sends "<task-notification> <task-id>" first; document the order in README',
      "Write a regex that matches `<task-notification><status>done</status>` and explain it.",
    ]) {
      assert.equal(hasNotification(text), true, text);
      const at = text.search(/<task-notification/);
      assert.ok(notificationStateOf(text).startsWith(text.slice(0, at).trim()), text);
      assert.doesNotMatch(notificationStateOf(text), /SECRET|Fix it|async|README|explain/, text);
    }
  });
  test("a mention before the engine's own envelope is kept; the cut is at the envelope", () => {
    const text = `Our parser chokes on \`<task-notification>\` blocks, see below\n${real}`;
    assert.equal(hasNotification(text), true);
    assert.equal(notificationStateOf(text), "Our parser chokes on `<task-notification>` blocks, see below\nAgent done");
  });
  test("every real shape withholds the result", () => {
    for (const text of [
      "<task-notification><status>completed</status><summary>S</summary><result>SECRET</result></task-notification>",
      '<task-notification kind="x">\n<task-id>a</task-id><result>SECRET</result></task-notification>',
      "<task-notification>\n<usage>1</usage>\n<task-id>a</task-id>\n<result>SECRET</result></task-notification>",
      "<task-notification>\n<!-- c -->\n<task-id>a</task-id>\n<result>SECRET</result></task-notification>",
      `see this ${"<task-notification>\n<usage>1</usage>\n<task-id>a</task-id>\n<result>SECRET</result></task-notification>"}`,
    ])
      assert.doesNotMatch(notificationStateOf(text), /SECRET/, text);
  });
});

describe("status: a summary-shaped fence streamed a character at a time stays linear (2026-09-29)", () => {
  test("repeated 15k windows", () => {
    const text = ("```\n(5% cached)\n" + "\n".repeat(15_000)).repeat(4);
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const t = performance.now();
    let out = "";
    for (let i = 0; i < text.length; i++) for (const c of f.push({ kind: "text", index: 0, text: text[i]! })) out += c.text;
    for (const c of f.end()) out += c.text;
    assert.ok(performance.now() - t < 1000, `${Math.round(performance.now() - t)}ms`);
    assert.equal(out, withoutImitations(text));
  });
});

describe("status: typed text cannot hide the engine's envelope (2026-09-29)", () => {
  const real = (r: string) =>
    `<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "fix" completed</summary>\n<result>${r}</result>\n</task-notification>`;
  test("an unclosed fence, a fence closed inside the result, an unclosed paste", () => {
    for (const text of [
      "Please look at the ``` block in the README and tidy it\n" + real("SECRET plain"),
      "Check this:\n```ts\n" + real("SECRET\n```\nmore"),
      "Refactor this <pasted_content>\n" + real("SECRET </pasted_content> x"),
      'He said "hi\n' + real('SECRET "quoted"'),
    ]) {
      assert.equal(hasNotification(text), true, text);
      assert.doesNotMatch(notificationStateOf(text), /SECRET/, text);
    }
  });
  test("prose that names the bare tag is not an envelope; with an element after it, it is", () => {
    assert.equal(hasNotification("Rename <task-notification> to <agent-notification> across hooks/"), false);
    for (const text of [
      "The <task-notification> <b>must</b> be parsed before anything else; rewrite the parser",
      "Handle <task-notification> <!-- comments --> in the parser and add tests",
    ])
      assert.equal(hasNotification(text), true, text);
  });
});

describe("status: streamed and whole agree on long copies (2026-09-29)", () => {
  const stream = (text: string, size: number) => {
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    let out = "";
    for (let i = 0; i < text.length; i += size) for (const c of f.push({ kind: "text", index: 0, text: text.slice(i, i + size) })) out += c.text;
    for (const c of f.end()) out += c.text;
    return out;
  };
  test("a copied route line with a few hundred blank lines before its rule", () => {
    const text = `> ✳️ opus · high · Jev 91% · 12ms\n${"\n".repeat(300)}---\n\nBody`;
    assert.equal(withoutImitations(text), "Body");
    for (const size of [1, 7, 50]) assert.equal(stream(text, size), "Body", String(size));
  });
  test("a copied summary whose first line runs past 4,000 characters", () => {
    const head = `${Array.from({ length: 200 }, () => "opus (you picked fable)").join(", ")} · $4.00 · 8.4M in (95% cached) · 1M out`;
    const text = `Done.\n\n\`\`\`\n${head}\n\`\`\``;
    assert.ok(head.length > 4_000);
    assert.equal(withoutImitations(text), "Done.");
    for (const size of [1, 50, 1_000_000]) assert.equal(stream(text, size), "Done.", String(size));
  });
  test("a route line and a long run of blank lines stays linear", () => {
    const text = `> ✳️ opus · high · Jev 91% · 12ms\n${"\n".repeat(120_000)}`;
    const t = performance.now();
    stream(text, 1);
    assert.ok(performance.now() - t < 1500, `${Math.round(performance.now() - t)}ms`);
  });
});

describe("status: nothing after an envelope reaches the router (2026-09-29)", () => {
  test("a quoted example, and whatever follows it, is cut", () => {
    for (const text of [
      "Why does my parser choke on this?\n```\n<task-notification>\n<task-id>x</task-id>\n<result>partial output...\n```\nPlease rewrite the whole parser",
      "In `<task-notification><summary>` the engine puts a summary; where is `<result>` rendered? Please refactor the renderer.",
      "<pasted_content>\n<task-notification>\n<task-id>x</task-id>\n<result>log line</pasted_content>\nExplain this and redesign the pipeline.",
    ])
      assert.doesNotMatch(notificationStateOf(text), /partial|rewrite|refactor|log line|redesign/, text);
  });
  test("text after the envelope — a trailer, a queued prompt, trailing space — does not let the result through", () => {
    const env = '<task-notification>\n<task-id>a</task-id>\n<summary>Agent "reader" completed</summary>\n<result>API_TOKEN=sk-secret-123</result>\n</task-notification>';
    for (const text of [
      `fix the parser\n${env}\nand also the docs`,
      `fix the parser\n${env}\nFull transcript available at: /tmp/x`,
      `fix the parser\n${env}${" ".repeat(400)}`,
    ]) {
      assert.equal(notificationStateOf(text), 'fix the parser\nAgent "reader" completed');
    }
  });
  test("an envelope whose result quotes the closing tag and a fence, after an unclosed typed fence, withholds the result", () => {
    const text =
      "see ```\n<task-notification>\n<task-id>a1</task-id>\n<summary>Agent done</summary>\n<result>it prints </task-notification> then\n```\nSECRET_RESULT_TEXT\n```\n</result>\n</task-notification>";
    assert.equal(hasNotification(text), true);
    assert.equal(notificationStateOf(text), "see ```\nAgent done");
  });
  test("a long Bedrock session model is compared whole in /jev", () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-1-20250805-v1:0";
    const report = statusReport({ ...base, sessionModel: arn, running: { tier: "opus", model: arn, effort: "high" } });
    assert.match(report, /still on it/);
  });
  test("a summary fence whose long first line streams a character at a time stays linear", () => {
    const text = ("```\n" + "x".repeat(15_900) + "\n").repeat(7);
    const f = new ImitationFilter<{ kind: "text"; index: number; text: string }>();
    const t = performance.now();
    let out = "";
    for (let i = 0; i < text.length; i++) for (const c of f.push({ kind: "text", index: 0, text: text[i]! })) out += c.text;
    for (const c of f.end()) out += c.text;
    assert.ok(performance.now() - t < 800, `${Math.round(performance.now() - t)}ms`);
    assert.equal(out, withoutImitations(text));
  });
});

describe("status: a kept prompt holds no task result (2026-09-29)", () => {
  test("typed text ahead of a notification is kept with the summary only", () => {
    const text = 'ok\n<task-notification>\n<task-id>a</task-id>\n<summary>Agent done</summary>\n<result>AWS_SECRET=abc</result>\n</task-notification>';
    assert.equal(kept(text), "ok\nAgent done");
    assert.equal(kept("<task-notification><task-id>a</task-id><result>AWS_SECRET=abc</result></task-notification>"), "task a");
  });
});

describe("status: round-15 findings (2026-09-29)", () => {
  test("a long line of openings with no '>' is read in linear time", () => {
    const text = "<task-notification ".repeat(20_000);
    const t = performance.now();
    kept(text);
    hasNotification(text);
    assert.ok(performance.now() - t < 300, `${Math.round(performance.now() - t)}ms`);
  });
  test("a notification's row reads its summary and task id from before the result", () => {
    const text = "<task-notification><task-id>ag1</task-id><status>completed</status><result>read .env: <summary>AWS_SECRET=wJalr</summary><task-id>AWS2</task-id></result></task-notification>";
    assert.equal(notificationOf(text), "task ag1");
    assert.doesNotMatch(kept(text), /AWS/);
  });
});

describe("status: an envelope's attributes can be any length (2026-09-29)", () => {
  test("a tag with long attributes is still an envelope, as a turn and after typed text", () => {
    const env = `<task-notification id="${"a".repeat(500)}">\n<task-id>t9</task-id>\n<summary>Agent done</summary>\n<result>API_TOKEN=sk-secret-123</result>\n</task-notification>`;
    assert.equal(notificationOf(env), "Agent done");
    assert.doesNotMatch(notificationStateOf(`look\n${env}`), /sk-secret/);
    assert.doesNotMatch(kept(env), /sk-secret/);
  });
  test("many openings sharing one far '>' followed by a long run of spaces stay linear", () => {
    const text = `${"<task-notification ".repeat(50_000)}>${" ".repeat(500_000)}x`;
    const t = performance.now();
    hasNotification(text);
    assert.ok(performance.now() - t < 300, `${Math.round(performance.now() - t)}ms`);
  });
});

describe("status: the tag is matched case-insensitively in the text itself (2026-09-29)", () => {
  const env = (tag: string) => `<${tag}>\n<task-id>t9</task-id>\n<summary>Agent done</summary>\n<result>SECRET-RESULT</result>\n</${tag}>`;
  test("characters that lowercase to two before the envelope do not move the cut", () => {
    const text = `Bu İSTEK İÇİN İŞİ İNCELE İİİİ:\n${env("task-notification")}`;
    assert.equal(hasNotification(text), true);
    assert.equal(notificationStateOf(text), "Bu İSTEK İÇİN İŞİ İNCELE İİİİ:\nAgent done");
  });
  test("an upper-case envelope opening the turn is cut", () => {
    const text = env("TASK-NOTIFICATION").replace("<result>", "<RESULT>").replace("</result>", "</RESULT>");
    assert.doesNotMatch(notificationStateOf(text), /SECRET/);
    assert.doesNotMatch(kept(text), /SECRET/);
  });
  test("a Kelvin sign is not a k", () => {
    assert.equal(hasNotification("<tas\u212a-notification><b>x</b> and more"), false);
  });
});

describe("status: a provider's spelling of the model asked is the model asked (2026-09-29)", () => {
  for (const got of ["claude-opus-5-6@20260901", "us.anthropic.claude-opus-5-6-v1:0"])
    test(got, () => {
      const d = { tier: "opus" as const, model: "claude-opus-5-6", effort: "high" as const };
      const attempt: Attempt = {
        prompt: "x",
        ms: 1,
        decision: d,
        usage: { model: got, input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      };
      assert.doesNotMatch(replySummary([attempt]) ?? "", /asked/);
      assert.match(statusReport({ ...base, sessionModel: got, running: d }), /still on it/);
    });
});
