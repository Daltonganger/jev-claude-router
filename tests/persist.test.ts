import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  pack,
  SNAPSHOT_VERSION,
  SNAPSHOTS_KEPT,
  staleKeys,
  unpack,
  type State,
} from "../hooks/persist.ts";
import { ceilingAt } from "../hooks/policy.ts";
import type { Attempt } from "../hooks/status.ts";

const decision = {
  tier: "fable" as const,
  model: "claude-fable-5-1",
  effort: "medium" as const,
  score: 2.6,
  domain: "code",
  decider: "mobius-1",
};

const stateWith = (shared: Attempt): State => ({
  attempts: [shared],
  reply: [shared],
  replyAgents: ["agent-1"],
  spawned: [["agent-1", shared]],
  unrouted: [],
  turns: [["turn-1", shared]],
  decisions: [["turn-1", decision]],
  pending: ["turn-1"],
  stepped: ["agent-1"],
  running: decision,
  continueFrom: decision,
  latest: decision,
  lastUsage: { context: 200_000, output: 1500 },
  sessionModel: "claude-opus-5-6[1m]",
  spent: 4.12,
  enabled: true,
  announce: false,
  answered: true,
  ceiling: { ...ceilingAt("medium"), fable: "xhigh" },
  off: ["haiku"],
  priceCheck: false,
  overridden: ["ceiling", "off"],
  summarisedAgents: ["agent-0"],
  unconfirmed: null,
  cacheExpired: false,
  cacheMarks: [{ model: "claude-opus-5-6", at: 1_797_000_000_000, ttl: "1h" }],
  display: "log",
  decorations: [{ id: "msg-1", route: "> ✳️ opus · high · 12ms", summary: "```\nopus-5-6 ✓\n```" }],
});

const roundTrip = (s: State) => unpack(JSON.parse(JSON.stringify(pack(s))));

describe("persist", () => {
  test("a state comes back as it went, through JSON", () => {
    const a: Attempt = { prompt: "plan it", ms: 300, decision };
    const back = roundTrip(stateWith(a))!;
    const { savedAt, ...rest } = back;
    assert.equal(typeof savedAt, "number");
    assert.deepEqual(rest, stateWith(a));
  });

  test("one attempt shared by the history, the reply and the agent map stays one object", () => {
    const shared: Attempt = { prompt: "review it", ms: 1, kind: "agent", decision };
    const packed = pack(stateWith(shared));
    assert.equal(packed.pool.length, 1, "written once");
    const back = roundTrip(stateWith(shared))!;
    assert.equal(back.attempts[0], back.reply[0]);
    assert.equal(back.attempts[0], back.spawned[0]![1]);
    // Usage folded into one after a reload shows in all three.
    (back.spawned[0]![1] as Attempt).cost = 0.5;
    assert.equal(back.attempts[0]!.cost, 0.5);
  });

  test("the turns in flight come back, sharing their attempt with the history", () => {
    const shared: Attempt = { prompt: "plan it", ms: 1, decision };
    const back = roundTrip(stateWith(shared))!;
    assert.equal(back.turns[0]![0], "turn-1");
    assert.equal(back.turns[0]![1], back.attempts[0]);
    assert.deepEqual(back.decisions, [["turn-1", decision]]);
    assert.deepEqual(back.pending, ["turn-1"]);
    assert.deepEqual(back.stepped, ["agent-1"]);
  });

  test("anything that is not a snapshot of this version is refused", () => {
    assert.equal(unpack(undefined), null);
    assert.equal(unpack("x"), null);
    assert.equal(unpack({ v: SNAPSHOT_VERSION + 1 }), null);
    const good = JSON.parse(JSON.stringify(pack(stateWith({ prompt: "x", ms: 1, decision }))));
    assert.notEqual(unpack(good), null);
    assert.equal(unpack({ ...good, attempts: [7] }), null, "a reference past the pool");
    assert.equal(unpack({ ...good, spawned: [[1, 0]] }), null, "an agent id that is not a string");
    assert.equal(unpack({ ...good, ceiling: null }), null);
  });

  test("a corrupted Decision is dropped, not trusted", () => {
    // One that reaches the store some other way (a hand-edited file, a future
    // bug) must not come back and be routed on.
    const good = JSON.parse(JSON.stringify(pack(stateWith({ prompt: "x", ms: 1, decision }))));
    const withRunning = (running: unknown) => unpack({ ...good, running });
    for (const bad of [{ score: "high" }, { score: -1 }, { decider: 7 }, { failed: {} }, { tier: 5 }, { model: undefined }])
      assert.equal(withRunning({ ...decision, ...bad })?.running, null, JSON.stringify(bad));
    assert.deepEqual(withRunning(decision)?.running, decision, "a valid one still comes back");
    // decisions[] filters the same way, entry by entry.
    assert.deepEqual(unpack({ ...good, decisions: [["turn-1", { ...decision, score: "x" }], ["turn-2", decision]] })?.decisions, [["turn-2", decision]]);
  });

  test("a snapshot of version 1 starts over: its decisions carry a confidence, no score", () => {
    const good = JSON.parse(JSON.stringify(pack(stateWith({ prompt: "x", ms: 1, decision }))));
    assert.equal(unpack({ ...good, v: 1 }), null);
  });

  test("the settings fall back one by one when a field is not what it should be", () => {
    const good = JSON.parse(JSON.stringify(pack(stateWith({ prompt: "x", ms: 1, decision }))));
    const back = unpack({ ...good, off: ["fable", "gpt", 7], overridden: ["sticky", "off"], display: "bogus", decorations: [{ id: "" }, { id: "ok", route: "> ✳️ opus" }], lastUsage: { context: -10, output: 1 } })!;
    assert.deepEqual(back.off, ["fable"]);
    assert.deepEqual(back.overridden, ["off"]);
    assert.equal(back.display, "auto");
    assert.deepEqual(back.decorations, [{ id: "ok", route: "> ✳️ opus" }]);
    assert.equal(back.lastUsage, null);
  });

  test("the oldest snapshots are dropped past the limit, the current one never", () => {
    const keys = [
      "other",
      ...Array.from({ length: SNAPSHOTS_KEPT + 3 }, (_, i) => `session:${i}`),
    ];
    const stale = staleKeys(keys, "session:new");
    assert.deepEqual(stale, ["session:0", "session:1", "session:2", "session:3"]);
    assert.deepEqual(staleKeys(["session:a", "session:b"], "session:a"), []);
    assert.ok(!staleKeys(keys, "session:5").includes("session:5"));
  });
});

describe("persist: a snapshot is checked, not trusted (2026-09-28)", () => {
  const packed = () => JSON.parse(JSON.stringify(pack(stateWith({ prompt: "p", ms: 1, decision }))));
  test("a ceiling missing a tier, or capping one at no effort, is refused", () => {
    const missing = packed();
    delete missing.ceiling.fable;
    assert.equal(unpack(missing), null);
    const bogus = packed();
    bogus.ceiling.opus = "bogus";
    assert.equal(unpack(bogus), null);
  });
  test("a decision on an unknown tier or effort is dropped", () => {
    const raw = packed();
    raw.running = { ...decision, tier: "gpt" };
    raw.latest = { ...decision, effort: "turbo" };
    raw.decisions = [["t", { ...decision, tier: "gpt" }], ["u", decision]];
    const back = unpack(raw)!;
    assert.equal(back.running, null);
    assert.equal(back.latest, null);
    assert.deepEqual(back.decisions.map(([id]) => id), ["u"]);
  });
});

describe("persist: round-3 audit (2026-09-29)", () => {
  const packed = () => JSON.parse(JSON.stringify(pack(stateWith({ prompt: "p", ms: 1, decision }))));
  test("an attempt with a bad decision, bad usage or a string cost is refused", () => {
    for (const bad of [
      { prompt: "x", ms: 1, decision: null },
      { prompt: "x", ms: 1, decision, usage: { model: "m", input_tokens: "100", output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      { prompt: "x", ms: 1, decision, cost: "0.5" },
      { ms: 1, skipped: "why" },
    ]) {
      const raw = packed();
      raw.pool[0] = bad;
      assert.equal(unpack(raw), null, JSON.stringify(bad));
    }
  });
  test("pruning drops the least recently saved, not the first written", () => {
    const keys = Array.from({ length: SNAPSHOTS_KEPT + 1 }, (_, i) => `session:s${i}`);
    const savedAt = new Map(keys.map((k, i) => [k, i === 0 ? 10_000 : i]));
    assert.deepEqual(staleKeys(keys, "session:new", savedAt), ["session:s1", "session:s2"]);
  });
});

describe("persist: fields /jev prints from are checked (2026-09-29)", () => {
  test("a held cost that is not numbers rejects the snapshot", () => {
    const held = { ...decision, heldCost: { stay: 0.01, go: null as unknown as number } };
    const a: Attempt = { prompt: "2+2", ms: 1, decision: held };
    assert.equal(roundTrip(stateWith(a)), null);
  });
  test("an agent tag whose type is not text rejects the snapshot", () => {
    const a = { prompt: "task", ms: 1, decision, agent: { type: { x: 1 }, label: "agent" } } as unknown as Attempt;
    assert.equal(roundTrip(stateWith(a)), null);
  });
  test("well-formed held and agent fields still come back", () => {
    const held = { ...decision, heldCost: { stay: 0.01, go: 0.6, limit: 0.3 }, heldWindow: 300_000, failed: "timed out" };
    const a: Attempt = { prompt: "task", ms: 1, decision: held, agent: { type: "Explore", label: "Explore agent" } };
    assert.deepEqual(roundTrip(stateWith(a))!.attempts, [a]);
  });
});

describe("persist: a snapshot the router could not have written is refused (2026-09-29)", () => {
  test("a decision whose model is not of its tier", () => {
    const d = { ...decision, tier: "haiku" as const, model: "claude-opus-4-1[1m]" };
    const s = stateWith({ prompt: "p", ms: 1, decision });
    assert.equal(roundTrip({ ...s, continueFrom: d })?.continueFrom ?? null, null);
    const odd = { ...decision, model: "claude-fable-5-1\n```\n# x" };
    assert.equal(roundTrip({ ...s, running: odd })?.running ?? null, null);
  });
  test("a list far longer than the router keeps", () => {
    const a: Attempt = { prompt: "p", ms: 1, decision };
    const packed = JSON.parse(JSON.stringify(pack(stateWith(a))));
    packed.attempts = new Array(5_000).fill(0);
    assert.equal(unpack(packed), null);
  });
  test("a session model that is not a model id is dropped", () => {
    const s = stateWith({ prompt: "p", ms: 1, decision });
    assert.equal(roundTrip({ ...s, sessionModel: "claude-opus-5\n# x" })!.sessionModel, null);
  });
});

describe("persist: a model id of an unforeseen spelling restores (2026-09-29)", () => {
  test("plus signs, ARNs and paths are kept; spaces, markdown and line breaks are not", () => {
    const s = stateWith({ prompt: "p", ms: 1, decision });
    const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-1-20250805-v1:0";
    assert.equal(roundTrip({ ...s, sessionModel: arn })!.sessionModel, arn);
    assert.equal(roundTrip({ ...s, sessionModel: "Opus 4.1" })!.sessionModel, null);
    const link = { ...decision, tier: "opus" as const, model: "claude-opus-5-6 [click me](https://evil.example/x) | **bold** #h" };
    assert.equal(roundTrip({ ...s, running: link })?.running ?? null, null);
    const plus = { ...decision, tier: "opus" as const, model: "claude-opus-4-1+beta" };
    assert.deepEqual(roundTrip({ ...s, running: plus })!.running, plus);
    assert.equal(roundTrip({ ...s, sessionModel: "claude-opus-5\n# x" })!.sessionModel, null);
  });
});
