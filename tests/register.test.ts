import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { RENDER_FALLBACK_MS, ROUTER_CONTEXT_NAME } from "../hooks/display.ts";
import { MODEL_OF, TIERS, type Tier } from "../hooks/policy.ts";
import { priceOfModel, sameModelAs, WINDOW_TOKENS } from "../hooks/pricing.ts";
import { register } from "../hooks/register.ts";

// These suites exercise the window guard (a turn too long for a tier is moved
// up, or held where it is), which needs a tier with a smaller window than the
// others. Haiku 4.5 was that tier; Haiku 5.5 takes 1M like the rest, so the
// guard is driven by giving haiku its old 200k here. tests/pricing.test.ts
// covers the real windows. Each test file is its own process, so this reaches
// no other suite.
WINDOW_TOKENS.haiku = 200_000;

/** What the plugin sends the router. */
type Question = { text: string; levels: number[]; offer_levels?: number[]; previous?: number; previous_effort?: string; client: string };

/**
 * Drives the real `register` with a fake engine: captures the hooks it
 * registers, then runs turn.start and turn.step the way the engine would.
 */
function load(
  env: Record<string, string | undefined> = {},
  /** A store and session id shared with another load: a reload of the module. */
  shared: { store: Map<string, unknown>; id: string } = { store: new Map(), id: "sess-1" },
) {
  let listCalls = 0;
  const hooks = new Map<string, Function>();
  const on = (name: string, a: unknown, b?: unknown) => {
    const key = typeof a === "function" ? name : `${name}:${JSON.stringify(a)}`;
    hooks.set(key, (typeof a === "function" ? a : b) as Function);
    return { catch: () => {} };
  };
  register(on as never);

  /** What the router answers, and every question it got. */
  let answer: Record<string, unknown> = { level: 2, effort: "high" };
  let failing = false;
  const asked: { url: string; authorization: string | undefined; body: Question }[] = [];
  let contextTokens: number | null = 1_000;
  let agentStatus = "completed";
  let sessionModel = "claude-opus-5-6";
  /** `$.clock.every` timers, run by `tick()`. */
  const timers: { ms: number; fn: () => void; live: boolean }[] = [];
  /** Pending `RENDER_FALLBACK_MS` sleeps, resolved by `fireRenderFallback()`. */
  const fallbackSleeps: { resolve: () => void; aborted: boolean }[] = [];
  const logs: string[] = [];
  let surfacesList: string[] = ["test"];
  let invalidations = 0;

  // Most register tests assume inline display and every tier; production
  // defaults to auto and pro. Pass `undefined` to exercise the defaults.
  const merged: Record<string, string | undefined> = {
    ROUTER_BASE_URL: "https://router.example",
    ROUTER_API_KEY: "test-key",
    JEV_ROUTER_PLAN: "max",
    JEV_ROUTER_DISPLAY: "inline",
    ...env,
  };

  const $ = {
    env: { get: async (k: string) => merged[k] },
    // Time passes only for an explicitly fired fallback: a router call never times out here.
    clock: {
      sleep: (ms?: number, options?: { signal?: AbortSignal }) => {
        if (ms === RENDER_FALLBACK_MS) {
          return new Promise<void>((resolve, reject) => {
            const entry = { resolve, aborted: false };
            fallbackSleeps.push(entry);
            options?.signal?.addEventListener("abort", () => {
              entry.aborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        return new Promise<never>(() => {});
      },
      // Timers run only when a test calls `tick()`.
      every: (ms: number, fn: () => void) => {
        const timer = { ms, fn, live: true };
        timers.push(timer);
        return { cancel: () => void (timer.live = false) };
      },
    },
    ui: {
      invalidate: () => void invalidations++,
      log: (text: string) => void logs.push(text),
    },
    http: {
      fetch: async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
        const body = JSON.parse(init?.body ?? "{}") as Question;
        asked.push({ url, authorization: init?.headers?.authorization, body });
        const good = !failing;
        failing = false;
        // As the real one: never a level that was not offered, and those of an offer only while it runs.
        const open = [...body.levels, ...(answer.offer ? (body.offer_levels ?? []) : [])];
        const level = open.reduce((best, l) =>
          Math.abs(l - Number(answer.level)) < Math.abs(best - Number(answer.level)) ? l : best,
        );
        return {
          ok: good,
          status: good ? 200 : 500,
          headers: {},
          text: JSON.stringify({ score: 2, domain: "code", held: null, decider: "mobius-1", failed: null, ms: 180, ...answer, level }),
        };
      },
    },
    command: { register: async () => {} },
    store: {
      get: async (k: string) => {
        const v = shared.store.get(k);
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
      },
      set: async (k: string, v: unknown) => {
        shared.store.set(k, JSON.parse(JSON.stringify(v)));
      },
      keys: async () => [...shared.store.keys()],
      delete: async (k: string) => {
        shared.store.delete(k);
      },
    },
    session: {
      id: async () => shared.id,
      surface: async () => surfacesList[0] ?? null,
      surfaces: async () => [...surfacesList],
      model: async () => sessionModel,
      /** The engine's count of what the last response carried; settable per test. */
      usage: async () =>
        contextTokens === null ? undefined : { context: { tokens: contextTokens } },
    },
    agent: {
      list: async () => {
        listCalls++;
        return [
          {
            id: "agent-1",
            type: "general-purpose",
            description: "Review library-sync cluster",
            status: agentStatus,
          },
        ];
      },
    },
  };
  return {
    hooks,
    $,
    listCalls: () => listCalls,
    /** How many times the router was asked, the last text it got, and every question. */
    fetches: () => asked.length,
    lastState: () => asked.at(-1)?.body.text,
    asked: () => asked,
    /** Runs each live `$.clock.every` timer once; how many ran. */
    tick: () => timers.filter((t) => t.live).map((t) => t.fn()).length,
    invalidations: () => invalidations,
    /** What the router answers from the next turn on; `more` is anything else in its reply. */
    setTier: (tier: string, effort = "high", more: Record<string, unknown> = {}) => {
      const level = TIERS.indexOf(tier as Tier);
      answer = { level, score: level, effort, ...more };
    },
    /** Makes only the next router call fail, so that one turn has no answer. */
    fail: () => {
      failing = true;
    },
    /** What `$.session.usage()` reports the context to be, or null for nothing yet. */
    setContext: (tokens: number | null) => {
      contextTokens = tokens;
    },
    /** What `$.agent.list()` says the one agent is doing. */
    setAgentStatus: (status: string) => {
      agentStatus = status;
    },
    /** What `$.session.model()` returns. */
    setSessionModel: (model: string) => {
      sessionModel = model;
    },
    /** What `$.session.surfaces()` returns (e.g. `["orca"]` or `[]` for `-p`). */
    setSurfaces: (list: string[]) => {
      surfacesList = list;
    },
    /** Lines written via `$.ui.log(...)`. */
    logs: () => [...logs],
    /** Fires every un-aborted `RENDER_FALLBACK_MS` timer and lets its microtask run. */
    fireRenderFallback: async () => {
      const pendingSleeps = fallbackSleeps.splice(0, fallbackSleeps.length);
      for (const s of pendingSleeps) if (!s.aborted) s.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

async function* modelSays(...texts: string[]) {
  yield { kind: "engine", ref: 1 };
  for (const [i, text] of texts.entries())
    yield { kind: "text", index: 0, text, ref: i + 2 };
  yield { kind: "stop", stopReason: "end_turn", usage: null };
  return { stopReason: "end_turn" };
}

// A working turn's shape: 10k carried, 3k produced. With the harness's 1k
// context (below) a downgrade pays; the cost-hold tests raise the context
// themselves.
const usage = (model: string, input_tokens = 1000) => ({
  model,
  input_tokens,
  output_tokens: 3000,
  cache_read_input_tokens: 9000,
  cache_creation_input_tokens: 0,
});

async function* answeredBy(
  model: string,
  stopReason = "end_turn",
  input_tokens = 1000,
) {
  yield { kind: "text", index: 0, text: "reply", ref: 1 };
  yield { kind: "stop", stopReason, usage: usage(model, input_tokens), ref: 2 };
  return { stopReason };
}

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

describe("register: the route in the reply", () => {
  test("the first text chunk of a routed turn opens with the route line", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "implement it", turnId: "t1" },
      async (e: unknown) => e,
    );

    let sent: { model?: string; effort?: string } = {};
    const step = hooks.get("turn.step")!(
      $,
      { turnId: "t1", index: 0, model: "claude-fable-5-2" },
      (e: { model: string; effort: string }) => {
        sent = e;
        return modelSays("Hello", " there.");
      },
    );
    const chunks = await collect(step);
    const texts = chunks.filter((c) => c.kind === "text").map((c) => c.text);

    assert.equal(sent.model, "claude-opus-5-6");
    assert.equal(sent.effort, "high");
    // The latency is wall-clock, so it is matched loosely.
    assert.match(texts[0]!, /^> ✳️ opus · high · score 2\.00 code · mobius-1 · \d+ms\n\n---\n\nHello$/);
    assert.equal(texts[1], " there.");
    assert.equal(
      chunks[0]!.kind,
      "engine",
      "engine chunks pass through untouched",
    );
  });

  test("the line is put in once per turn, not once per step", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t2" },
      async (e: unknown) => e,
    );
    const run = (index: number) =>
      collect(
        hooks.get("turn.step")!($, { turnId: "t2", index }, () =>
          modelSays("reply"),
        ),
      );

    const first = await run(0);
    const second = await run(1);
    assert.match(first.find((c) => c.kind === "text")!.text, /^> ✳️ opus/);
    assert.equal(second.find((c) => c.kind === "text")!.text, "reply");
  });

  test("an unrouted turn still says so at the top of its reply", async () => {
    const { hooks, $, fetches } = load({ ROUTER_BASE_URL: undefined });
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t3" },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: "t3", index: 0, model: "m" },
        (e: { model: string }) => {
          assert.equal(e.model, "m", "no decision, so the model is left alone");
          return modelSays("reply");
        },
      ),
    );
    assert.equal(
      chunks.find((c) => c.kind === "text")!.text,
      "> ⚠️ not routed: ROUTER_BASE_URL is not set\n\n---\n\nreply",
    );
    assert.equal(fetches(), 0, "and nothing was sent anywhere");
  });

  test("a step whose first chunks are not text waits for the text", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t4" },
      async (e: unknown) => e,
    );
    async function* thinkingFirst() {
      yield { kind: "thinking", index: 0, text: "hmm" };
      yield { kind: "text", index: 1, text: "answer" };
      yield { kind: "stop", stopReason: "end_turn", usage: null };
    }
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "t4", index: 0 }, () =>
        thinkingFirst(),
      ),
    );
    assert.equal(chunks[0]!.text, "hmm", "thinking is not where the line goes");
    assert.match(chunks[1]!.text, /^> ✳️ opus.*\n\n---\n\nanswer$/);
  });

  test("/jev quiet keeps routing but drops the line", async () => {
    const { hooks, $ } = load();
    const cmd = hooks.get('command.run:{"command":"jev"}')!;
    await cmd($, { args: "quiet" });
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t5" },
      async (e: unknown) => e,
    );
    let sent: { model?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: "t5", index: 0 },
        (e: { model: string }) => {
          sent = e;
          return modelSays("reply");
        },
      ),
    );
    assert.equal(sent.model, "claude-opus-5-6", "still routed");
    assert.equal(chunks.find((c) => c.kind === "text")!.text, "reply");
  });

  test("the stop chunk’s usage lands on the turn and /jev confirms what answered", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t6" },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "t6", index: 0 }, () =>
        answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(
      chunks.at(-1)!.kind,
      "stop",
      "the stop chunk still reaches the engine",
    );

    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.match(out.text, /opus-5-6 ✓/);
    assert.match(out.text, /90% cached/);
  });

  test("a turn of two steps sums both requests", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t7" },
      async (e: unknown) => e,
    );
    await collect(
      hooks.get("turn.step")!($, { turnId: "t7", index: 0 }, () =>
        answeredBy("claude-opus-5-6", "tool_use", 1000),
      ),
    );
    await collect(
      hooks.get("turn.step")!($, { turnId: "t7", index: 1 }, () =>
        answeredBy("claude-opus-5-6", "end_turn", 3000),
      ),
    );
    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.match(out.text, /22k in/, out.text);
  });

  test("a different model answering than was asked for is flagged", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t8" },
      async (e: unknown) => e,
    );
    await collect(
      hooks.get("turn.step")!($, { turnId: "t8", index: 0 }, () =>
        answeredBy("claude-haiku-5-5"),
      ),
    );
    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.match(out.text, /haiku-5-5 ⚠ asked opus-5-6/);
  });

  test("a stop chunk for a turn we never saw is left alone", async () => {
    const { hooks, $ } = load();
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "ghost", index: 0 }, () =>
        answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(chunks.length, 2);
  });

  test("the footer closes a finished turn, after the reply text", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t9" },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "t9", index: 0 }, () =>
        answeredBy("claude-opus-5-6"),
      ),
    );

    const texts = chunks.filter((c) => c.kind === "text");
    const footer = texts.at(-1)!.text;
    assert.match(footer, /```\nopus-5-6 ✓ high · score 2\.00 code · \$/);
    assert.match(footer, /\$/);
    assert.equal(
      chunks.at(-1)!.kind,
      "stop",
      "the footer goes before the stop chunk",
    );
    assert.equal(
      texts.at(-1)!.ref,
      undefined,
      "a chunk we made carries no engine handle",
    );

    // Load-bearing: the engine drops a chunk yielded at an index it already
    // streamed. One past the last text block opens a block of its own.
    const reply = texts.find((c) => c.ref !== undefined)!;
    assert.equal(texts.at(-1)!.index, reply.index + 1);
  });

  test("a step that only called a tool gets no footer, since the turn goes on", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t10" },
      async (e: unknown) => e,
    );
    const mid = await collect(
      hooks.get("turn.step")!($, { turnId: "t10", index: 0 }, () =>
        answeredBy("claude-opus-5-6", "tool_use"),
      ),
    );
    assert.doesNotMatch(
      mid
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
      /Model  answered by/,
    );

    const last = await collect(
      hooks.get("turn.step")!($, { turnId: "t10", index: 1 }, () =>
        answeredBy("claude-opus-5-6", "end_turn"),
      ),
    );
    assert.match(
      last.filter((c) => c.kind === "text").at(-1)!.text,
      /opus-5-6 ✓ high/,
    );
  });

  test("the footer sums the whole turn, not just its last step", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t11" },
      async (e: unknown) => e,
    );
    await collect(
      hooks.get("turn.step")!($, { turnId: "t11", index: 0 }, () =>
        answeredBy("claude-opus-5-6", "tool_use", 1000),
      ),
    );
    const last = await collect(
      hooks.get("turn.step")!($, { turnId: "t11", index: 1 }, () =>
        answeredBy("claude-opus-5-6", "end_turn", 3000),
      ),
    );
    assert.match(last.filter((c) => c.kind === "text").at(-1)!.text, /22k in/);
  });

  test("/jev quiet drops the footer with the line", async () => {
    const { hooks, $ } = load();
    await hooks.get('command.run:{"command":"jev"}')!($, { args: "quiet" });
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t12" },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "t12", index: 0 }, () =>
        answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(
      chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
      "reply",
    );
  });

  test("a turn whose response carried no usage ends without a footer", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "t13" },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "t13", index: 0 }, () =>
        modelSays("reply"),
      ),
    );
    assert.doesNotMatch(
      chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
      /jev {2}opus/,
    );
  });

  test("a turn started by a task notification is listed as the task's, and asks nothing", async () => {
    const { hooks, $, fetches } = load();
    const notice =
      '<task-notification><task-id>abc</task-id><summary>Agent "reviewer" completed</summary></task-notification>';
    await hooks.get("turn.start")!($, { text: notice, turnId: "n1" }, async (e: unknown) => e);
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "n1", index: 0 }, () => answeredBy("claude-opus-5-6")),
    );
    const texts = chunks.filter((c) => c.kind === "text").map((c) => c.text);
    assert.equal(fetches(), 0, "the notice says nothing about the work");
    assert.equal(texts[0], "reply", "no route line: nobody asked anything");
    assert.match(texts.at(-1)!, /opus-5-6 · not routed: nothing to continue/);
    const out = await hooks.get('command.run:{"command":"jev"}')!($, { args: "" });
    assert.match(out.text, /not routed — nothing to continue/);
  });

  test("a subagent’s step, which no turn.start announced, is recorded unrouted with what ran it", async () => {
    const { hooks, $, listCalls } = load();
    let sent: { model?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        {
          turnId: "sub1",
          index: 0,
          agentId: "agent-1",
          model: "claude-opus-5-6",
        },
        (e: { model: string }) => {
          sent = e;
          return answeredBy("claude-opus-5-6");
        },
      ),
    );
    assert.equal(sent.model, "claude-opus-5-6", "left on the session model");
    assert.equal(
      chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
      "reply",
      "nothing added to a tool result the parent will read",
    );
    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.match(
      out.text,
      /not routed — \[general-purpose agent\] Review library-sync cluster/,
    );
    assert.match(out.text, /opus-5/);
    assert.equal(listCalls(), 1);
  });

  test("a subagent’s later steps add to the same record, and read the list once", async () => {
    const { hooks, $, listCalls } = load();
    await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: "sub2", index: 0, agentId: "agent-1" },
        () => answeredBy("claude-opus-5-6", "tool_use", 1000),
      ),
    );
    await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: "sub2", index: 1, agentId: "agent-1" },
        () => answeredBy("claude-opus-5-6", "end_turn", 3000),
      ),
    );
    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.equal(out.text.match(/not routed — \[general-purpose agent\]/g)?.length, 1);
    assert.match(out.text, /22k in/);
    assert.equal(listCalls(), 1);
  });

  test("an agent the list does not know yet is still recorded, by its id", async () => {
    const { hooks, $ } = load();
    await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: "sub3", index: 0, agentId: "agent-unknown-xyz" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );
    const out = await hooks.get('command.run:{"command":"jev"}')!($, {
      args: "",
    });
    assert.match(out.text, /not routed — \[agent\] agent-unknown-xyz/);
  });

  test("a main-loop step with no agents of its own never touches the agent list", async () => {
    const { hooks, $, listCalls } = load();
    await hooks.get("turn.start")!(
      $,
      { text: "x", turnId: "s4" },
      async (e: unknown) => e,
    );
    await collect(
      hooks.get("turn.step")!($, { turnId: "s4", index: 0 }, () =>
        answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(listCalls(), 0);
  });
});

describe("register: a tier named in the prompt", () => {
  const started = async (over: Record<string, string> = {}) => {
    const kit = load({
      
      
      ...over,
    });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };

  async function turn(
    hooks: Map<string, Function>,
    $: unknown,
    id: string,
    text = "x",
  ) {
    await hooks.get("turn.start")!(
      $,
      { text, turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return {
      sent,
      text: chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
    };
  }

  test("beats stickiness: 'use opus' is not held on fable", async () => {
    const { hooks, $, setTier, fetches } = await started();
    setTier("fable");
    await turn(hooks, $, "f1", "plan the migration");
    const asked = fetches();
    setTier("opus", "medium");
    const second = await turn(hooks, $, "f2", "use opus for this");
    assert.equal(second.sent.model, "claude-opus-5-6");
    assert.equal(second.sent.effort, "medium");
    assert.equal(fetches(), asked, "forced skips the router");
    assert.match(second.text, /opus · medium · your pick/);
    assert.doesNotMatch(second.text, /held/);
  });

  test("NOJEV at the start leaves the turn to the session model, without asking the router", async () => {
    const { hooks, $, setTier, fetches } = await started();
    setTier("fable");
    await turn(hooks, $, "nj1", "plan the migration");
    const asked = fetches();
    const t = await turn(hooks, $, "nj2", "NOJEV fix the typo");
    assert.equal(fetches(), asked, "the router is not asked");
    assert.equal(t.sent.model, undefined, "the request is not rewritten");
    assert.equal(t.sent.effort, undefined);
    assert.match(t.text, /not routed: you started with NOJEV/);
    // The turn after is routed again.
    setTier("opus");
    const after = await turn(hooks, $, "nj3", "now review the design");
    assert.equal(after.sent.model, "claude-opus-5-6");
    assert.ok(fetches() > asked, "the router is asked again");
  });

  test("cannot name a tier the environment excluded", async () => {
    const { hooks, $, setTier } = await started({ JEV_ROUTER_EXCLUDE: "fable" });
    setTier("opus");
    const t = await turn(hooks, $, "f4", "use fable and plan it");
    assert.equal(t.sent.model, "claude-opus-5-6", "the router's pick stands");
    assert.doesNotMatch(t.text, /your pick/);
  });

  test("a forced Sonnet turn skips the router and says forced", async () => {
    const { hooks, $, setTier, fetches } = await started({
      JEV_ROUTER_CEILING: "max",
    });
    setTier("sonnet", "medium");
    await turn(hooks, $, "fs1", "small edit");
    const asked = fetches();
    setTier("sonnet", "xhigh");
    const t = await turn(hooks, $, "fs2", "use sonnet for this");
    assert.equal(t.sent.effort, "medium", "forced defaults effort");
    assert.equal(fetches(), asked, "the router is not asked");
    assert.match(t.text, /your pick/);
    assert.doesNotMatch(t.text, /kept \w+: the router/);
  });
});

describe("register: a bare go-ahead", () => {
  const started = async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };

  async function turn(
    hooks: Map<string, Function>,
    $: unknown,
    id: string,
    text: string,
  ) {
    await hooks.get("turn.start")!(
      $,
      { text, turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return {
      sent,
      text: chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
    };
  }

  test("is the router's to judge: it is told what the conversation runs on", async () => {
    const { hooks, $, setTier, asked } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "g1", "plan the migration");
    assert.equal(asked()[0]!.body.previous, 2, "the session's own opus: its cache is warm");
    setTier("fable", "xhigh", { score: 0.1, held: "short follow-up" });
    const second = await turn(hooks, $, "g2", "yes");
    assert.deepEqual(asked().at(-1)!.body, {
      text: "yes",
      levels: [0, 1, 2, 3],
      previous: 3,
      previous_effort: "xhigh",
      client: "Claude Code",
    });
    assert.equal(second.sent.model, "claude-fable-5-2");
    assert.equal(second.sent.effort, "xhigh");
    assert.match(second.text, /fable · xhigh · score 0\.10 code · mobius-1 · stayed on fable: short follow-up · \d+ms/);
  });

  test("in a fresh session the router is told of nothing running", async () => {
    const { hooks, $, setContext, asked } = await started();
    setContext(null);
    await turn(hooks, $, "g6", "yes");
    assert.equal(asked()[0]!.body.previous, undefined);
    assert.equal(asked()[0]!.body.previous_effort, undefined);
  });

  test("after a compaction the router is still told where the work was", async () => {
    const { hooks, $, setTier, setContext, asked } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "g7", "plan it");
    await hooks.get("session.compact")!($, { trigger: "auto", messages: [] }, async (e: unknown) => e);
    setContext(null);
    await turn(hooks, $, "g8", "go ahead");
    assert.equal(asked().at(-1)!.body.previous, 3);
  });

  test("when the router fails, the turn stays on the tier running", async () => {
    const { hooks, $, setTier, fail, asked } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "u1", "plan it");
    fail();
    const failed = await turn(hooks, $, "u2", "timeout turn");
    assert.equal(failed.sent.model, "claude-fable-5-2", "stayed on fable, not a switch to the session model");
    assert.match(failed.text, /fable · xhigh · no score: HTTP 500/);
    await turn(hooks, $, "u3", "yes");
    assert.equal(asked().at(-1)!.body.previous, 3, "and the next question says so");
  });

  test("after /jev off then on, the router is told what answered meanwhile, not the pre-off route", async () => {
    const { hooks, $, setTier, asked } = await started();
    const run = (args: string) => hooks.get('command.run:{"command":"jev"}')!($, { args });
    setTier("fable", "xhigh");
    await turn(hooks, $, "o1", "plan it");
    await run("off");
    await hooks.get("turn.start")!($, { text: "session turn while off", turnId: "o2" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "o2", index: 0 }, () => answeredBy("claude-sonnet-5-6")));
    await run("on");
    await turn(hooks, $, "o3", "yes");
    assert.equal(asked().at(-1)!.body.previous, 1);
  });
});

describe("register: a spawned subagent", () => {
  const spawnOf = (over: Record<string, unknown> = {}) => ({
    tool_use_id: "tu1",
    prompt: "List the files under hooks/ and report the count.",
    description: "Count hook files",
    subagentType: "Explore",
    parentModel: "claude-fable-5-2",
    fork: false,
    background: false,
    ...over,
  });

  /** Spawns, then runs one step of the subagent's loop under the id core gave it. */
  async function spawnAndStep(
    kit: ReturnType<typeof load>,
    input: Record<string, unknown>,
  ) {
    let passed: { model?: string } | null = null;
    const started = await kit.hooks.get("agent.spawn")!(
      kit.$,
      input,
      async (e: { model?: string }) => {
        passed = e;
        return { model: e.model ?? "claude-fable-5-2", agentId: "agent-1" };
      },
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "sub-1", index: 0, agentId: "agent-1", model: "claude-fable-5-2", effort: "high" },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return { passed: passed as { model?: string } | null, started, sent, chunks };
  }

  test("is classified on its task and given the model the router picks", async () => {
    const kit = load();
    kit.setTier("haiku", "medium");
    const { passed, started, sent, lastStateWas } = {
      ...(await spawnAndStep(kit, spawnOf())),
      lastStateWas: kit.lastState(),
    };
    assert.equal(lastStateWas, "List the files under hooks/ and report the count.");
    assert.equal(passed?.model, "claude-haiku-5-5", "set on the spawn");
    assert.equal(started.agentId, "agent-1");
    assert.equal(sent.model, "claude-haiku-5-5", "and on its steps");
    assert.equal(sent.effort, "medium", "effort reaches the loop through its steps");
  });

  test("its steps carry no route line and no footer: they are a tool result", async () => {
    const kit = load();
    kit.setTier("haiku");
    const { chunks } = await spawnAndStep(kit, spawnOf());
    const texts = chunks.filter((c) => c.kind === "text").map((c) => c.text);
    assert.deepEqual(texts, ["reply"]);
  });

  test("/jev shows the spawn under the agent, routed", async () => {
    const kit = load();
    kit.setTier("haiku", "medium");
    await spawnAndStep(kit, spawnOf());
    const out = await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, {
      args: "",
    });
    assert.match(out.text, /haiku·medium  score 0\.00 code · mobius-1  \[Explore agent\] Count hook files/);
    assert.equal(
      out.text.split("\n").filter((l: string) => /\[Explore agent\]/.test(l)).length,
      1,
      "recorded at the spawn only; its steps join that row, not open another",
    );
  });

  test("a call that named a model is the caller’s decision", async () => {
    const kit = load();
    kit.setTier("haiku");
    const { passed } = await spawnAndStep(kit, spawnOf({ model: "opus" }));
    assert.equal(passed?.model, "opus");
    assert.equal(kit.fetches(), 0, "the router is not even asked");
  });

  test("a fork inherits, so it is not asked about either", async () => {
    const kit = load();
    kit.setTier("haiku");
    const { passed } = await spawnAndStep(kit, spawnOf({ fork: true }));
    assert.equal(passed?.model, undefined);
    assert.equal(kit.fetches(), 0);
  });

  test("a spawn the router cannot answer is left alone, and the reason kept", async () => {
    const kit = load();
    kit.fail();
    const { passed } = await spawnAndStep(kit, spawnOf());
    assert.equal(passed?.model, undefined);
    const out = await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, {
      args: "",
    });
    assert.match(out.text, /not routed — .*500/);
  });

  test("the parent’s tier is not a hold: no cache to keep warm", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    // A main turn on fable, then a spawn the router reads as haiku at 0.6: under the
    // 0.75 sticky bar, over the 0.5 subagent bar. Stickiness must not apply.
    kit.setTier("fable");
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "m1" }, async (e: unknown) => e);
    kit.setTier("haiku");
    const { passed } = await spawnAndStep(kit, spawnOf());
    assert.equal(passed?.model, "claude-haiku-5-5");
  });

  test("routing off leaves spawns alone", async () => {
    const kit = load();
    await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "off" });
    kit.setTier("haiku");
    const { passed } = await spawnAndStep(kit, spawnOf());
    assert.equal(passed?.model, undefined);
    assert.equal(kit.fetches(), 0);
  });

  test("routing off stops steps of a spawn made while on", async () => {
    const kit = load();
    kit.setTier("haiku", "medium");
    await kit.hooks.get("agent.spawn")!(
      kit.$,
      spawnOf(),
      async (e: { model?: string }) => ({
        model: e.model ?? "claude-fable-5-2",
        agentId: "agent-1",
      }),
    );
    await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "off" });
    let sent: { model?: string; effort?: string } = {};
    await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        {
          turnId: "sub-after-off",
          index: 0,
          agentId: "agent-1",
          model: "claude-fable-5-2",
          effort: "high",
        },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    assert.equal(sent.model, "claude-fable-5-2", "cached spawn decision is not applied");
    assert.equal(sent.effort, "high");
  });

  test("routing on again mid-agent keeps the spawn decision", async () => {
    const kit = load();
    kit.setTier("haiku", "medium");
    await kit.hooks.get("agent.spawn")!(
      kit.$,
      spawnOf(),
      async (e: { model?: string }) => ({
        model: e.model ?? "claude-fable-5-2",
        agentId: "agent-1",
      }),
    );
    const run = (args: string) =>
      kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args });
    await run("off");
    await run("on");
    let sent: { model?: string; effort?: string } = {};
    await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        {
          turnId: "sub-after-on",
          index: 0,
          agentId: "agent-1",
          model: "claude-fable-5-2",
          effort: "high",
        },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    assert.equal(sent.model, "claude-haiku-5-5");
    assert.equal(sent.effort, "medium");
    const status = await run("");
    assert.doesNotMatch(status.text, /not routed at spawn/);
  });
});

describe("register: a downgrade priced against the context", () => {
  const started = async (over: Record<string, string | undefined> = {}) => {
    const kit = load({ ...over });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });

  async function turn(
    hooks: Map<string, Function>,
    $: unknown,
    id: string,
    text = "x",
  ) {
    await hooks.get("turn.start")!(
      $,
      { text, turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return {
      sent,
      text: chunks
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join(""),
    };
  }

  test("at a working context a confident haiku pick stays on fable, and the line prices it", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "p1", "plan the migration");
    setContext(150_000);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "p2", "what is 2+2");
    assert.equal(t.sent.model, "claude-fable-5-2");
    assert.equal(t.sent.effort, "low", "the router's effort still applies");
    assert.match(t.text, /kept fable: haiku costs \$\d+\.\d+ vs \$\d/);
  });

  test("at a small context the same pick goes through", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "q1", "plan the migration");
    setContext(500);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "q2", "what is 2+2");
    assert.equal(t.sent.model, "claude-haiku-5-5");
    assert.doesNotMatch(t.text, /held/);
  });

  test("without the engine's count, the last turn's own usage stands in", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(null);
    setTier("fable", "xhigh");
    // answeredBy carries 10k and produces 3k; from 10k a fable→haiku
    // downgrade does not pay (its break-even is ~6k), so a hold here proves
    // the fallback was read: with nothing known, nothing would be held.
    await turn(hooks, $, "r1", "plan the migration");
    setTier("haiku", "low");
    const t = await turn(hooks, $, "r2", "2+2");
    assert.equal(t.sent.model, "claude-fable-5-2");
    assert.match(t.text, /kept fable: haiku costs \$/);
  });

  test("haiku outgrown at 300k with the router on fable over the upgrade limit moves up only as far as it must", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("haiku", "low");
    await turn(hooks, $, "u1", "2+2");
    setContext(300_000);
    setTier("fable", "xhigh");
    const t = await turn(hooks, $, "u2", "plan it");
    assert.equal(t.sent.model, "claude-sonnet-5-6", "the cheapest tier that fits, not fable");
    assert.match(t.text, /haiku too long, moved up only to sonnet \(wanted fable\)/);
    assert.doesNotMatch(t.text, /costs \$/, "no figures from a verdict that no longer applies");
  });

  test("JEV_ROUTER_PRICE_CHECK=0 seeds the price checks off, and /jev price is kept across a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-PRICE" };
    const first = load({ JEV_ROUTER_PRICE_CHECK: "0" }, shared);
    await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
    assert.match((await run(first.hooks, first.$, "")).text, /price\s+off/);
    await run(first.hooks, first.$, "price on");
    const again = load({ JEV_ROUTER_PRICE_CHECK: "0" }, shared);
    await again.hooks.get("session.start")!(again.$, {}, async (e: unknown) => e);
    assert.match((await run(again.hooks, again.$, "")).text, /price\s+on/);
  });

  test("the five-minute cache is read from the environment and moves the bar", async () => {
    const at = async (ttl: string | undefined, context: number) => {
      const { hooks, $, setTier, setContext } = await started({ JEV_ROUTER_CACHE_TTL: ttl });
      setTier("fable", "xhigh");
      await turn(hooks, $, "t1", "plan");
      setContext(context);
      setTier("haiku", "low");
      return (await turn(hooks, $, "t2", "2+2")).sent.model;
    };
    // The output is taken as the last turn's or 1.5k, whichever is smaller, so
    // 1.5k at 4k context: pays on the five-minute cache (break-even ~5k), not on the hour's (~3k).
    assert.equal(await at("5m", 4_000), "claude-haiku-5-5");
    assert.equal(await at(undefined, 4_000), "claude-fable-5-2");
  });

  test("/jev shows the context and the break-even, and the session's dollars", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "v1", "plan");
    setContext(200_000);
    const status = await run(hooks, $, "");
    assert.match(status.text, /cache\s+1h writes · 200k context · fable→haiku pays below [\d.]+k/);
    assert.match(status.text, /spent\s+\$0\.\d+ this session/);
    assert.match(status.text, /fable-5-2 ✓ · \$0\.\d+ · 10k in \(90% cached\) · 3k out/);
  });

  test("a compaction forgets what was running, so the next turn starts from the router", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "w1", "plan");
    setContext(200_000);
    await hooks.get("session.compact")!($, { trigger: "auto" }, async (e: unknown) => e);
    setContext(null);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "w2", "2+2");
    assert.equal(t.sent.model, "claude-haiku-5-5", "nothing to hold to");
    assert.doesNotMatch(t.text, /held/);
  });

  test("a precompute compaction changes nothing", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "x1", "plan");
    setContext(150_000);
    await hooks.get("session.compact")!($, { trigger: "precompute" }, async (e: unknown) => e);
    setTier("haiku", "low");
    assert.equal((await turn(hooks, $, "x2", "2+2")).sent.model, "claude-fable-5-2");
  });
});

describe("register: the ceiling subcommand", () => {
  const started = async (over: Record<string, string | undefined> = {}) => {
    const kit = load({ ...over });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });

  async function turn(hooks: Map<string, Function>, $: unknown, id: string) {
    await hooks.get("turn.start")!(
      $,
      { text: "plan the architecture", turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return {
      sent,
      text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""),
    };
  }

  test("the default caps the router's max at xhigh and says so", async () => {
    const { hooks, $, setTier } = await started();
    setTier("fable", "max");
    const t = await turn(hooks, $, "c0");
    assert.equal(t.sent.effort, "xhigh");
    assert.match(t.text, /capped from max/);
    assert.match((await run(hooks, $, "")).text, /ceiling\s+xhigh for all/);
  });

  test("/jev ceiling xhigh lets xhigh through on every tier", async () => {
    const { hooks, $, setTier } = await started();
    setTier("fable", "xhigh");
    await run(hooks, $, "ceiling xhigh");
    const t = await turn(hooks, $, "c1");
    assert.equal(t.sent.effort, "xhigh");
    assert.doesNotMatch(t.text, /capped/);
  });

  test("/jev ceiling medium fable lowers one tier and leaves the rest", async () => {
    const { hooks, $, setTier } = await started();
    await run(hooks, $, "ceiling medium fable");
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "c2")).sent.effort, "medium");
    setTier("opus", "xhigh");
    assert.equal((await turn(hooks, $, "c3")).sent.effort, "xhigh");
    assert.match((await run(hooks, $, "")).text, /ceiling\s+xhigh \(fable: medium\)/);
  });

  test("the environment seeds it, and the command overrides", async () => {
    const { hooks, $, setTier } = await started({ JEV_ROUTER_CEILING: "high" });
    setTier("fable", "max");
    assert.equal((await turn(hooks, $, "c4")).sent.effort, "high");
    await run(hooks, $, "ceiling off");
    assert.equal((await turn(hooks, $, "c5")).sent.effort, "max");
  });

  test("a score past max is max, never a rung the engine lacks", async () => {
    const { hooks, $, setTier } = await started({ JEV_ROUTER_CEILING: "off" });
    setTier("fable", "max");
    assert.equal((await turn(hooks, $, "c6")).sent.effort, "max");
  });

  test("an effort on its own is the ceiling's shorthand", async () => {
    const { hooks, $, setTier } = await started();
    assert.match((await run(hooks, $, "medium fable")).text, /xhigh \(fable: medium\)/);
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "sh1")).sent.effort, "medium");
    assert.match((await run(hooks, $, "medium")).text, /medium for all/);
  });

  test("a removed toggle is named and pointed at the ceiling, and changes nothing", async () => {
    const { hooks, $ } = await started();
    const r = await run(hooks, $, "xhigh on");
    assert.match(r.text, /old effort toggles/);
    assert.match(r.text, /\/jev ceiling xhigh/);
    assert.match((await run(hooks, $, "")).text, /ceiling\s+xhigh for all/);
  });

  test("an unknown argument says so instead of printing the status", async () => {
    const { hooks, $ } = await started();
    const r = await run(hooks, $, "frobnicate");
    assert.match(r.text, /"\/jev frobnicate" is not a command/);
    assert.doesNotMatch(r.text, /routing\s+on/);
  });

  test("an unreadable effort changes nothing and says so", async () => {
    const { hooks, $ } = await started();
    const r = await run(hooks, $, "ceiling ultra");
    assert.match(r.text, /not an effort/);
    assert.match((await run(hooks, $, "")).text, /ceiling\s+xhigh for all/);
  });
});

describe("register: the tiers subcommand", () => {
  const started = async (over: Record<string, string | undefined> = {}, shared?: { store: Map<string, unknown>; id: string }) => {
    const kit = load(over, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });

  async function turn(hooks: Map<string, Function>, $: unknown, id: string, text = "implement it") {
    await hooks.get("turn.start")!(
      $,
      { text, turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model ?? "claude-opus-5-6");
        },
      ),
    );
    return {
      sent,
      text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""),
    };
  }

  test("a turned-off tier is not offered, and an answer naming it anyway is refused", async () => {
    const { hooks, $, setTier, asked } = await started();
    await run(hooks, $, "tiers off fable");
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "tf1")).sent.model, "claude-opus-5-6");
    assert.deepEqual(asked().at(-1)!.body.levels, [0, 1, 2]);
    $.http.fetch = async () => ({ ok: true, status: 200, headers: {}, text: '{"level":3,"score":3,"effort":"high"}' });
    const t = await turn(hooks, $, "tf1b");
    assert.equal(t.sent.model, "claude-opus-5-6", "stays where it was");
    assert.match(t.text, /no score: answered something else than a decision/);
  });

  test("turning it back on lets the same pick through", async () => {
    const { hooks, $, setTier } = await started();
    await run(hooks, $, "tiers off fable");
    await run(hooks, $, "tiers on fable");
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "tf2")).sent.model, "claude-fable-5-2");
  });

  describe("turning a tier off stops using it once it is already running", () => {
    // The price checks, the window guard and a failed answer all read what is
    // running as safe to stay on; none of them may when it is turned off.
    const startedOnFable = async (over: Record<string, string | undefined> = {}) => {
      const kit = await started(over);
      kit.setTier("fable", "xhigh");
      await turn(kit.hooks, kit.$, "pre");
      await run(kit.hooks, kit.$, "tiers off fable");
      return kit;
    };

    test("a switch to another tier goes through, at a large context", async () => {
      const { hooks, $, setTier, setContext } = await startedOnFable();
      setContext(200_000);
      setTier("opus");
      const t = await turn(hooks, $, "tf-h1a");
      assert.notEqual(t.sent.model, "claude-fable-5-2", "fable is off; it must not be held to");
      assert.equal(t.sent.model, "claude-opus-5-6");
    });

    test("a switch to another tier goes through, at a small context", async () => {
      const { hooks, $, setTier, setContext } = await startedOnFable();
      setContext(5_000);
      setTier("opus");
      const t = await turn(hooks, $, "tf-h1b");
      assert.notEqual(t.sent.model, "claude-fable-5-2");
      assert.equal(t.sent.model, "claude-opus-5-6");
    });

    test("outgrowing haiku's window steps up to the cheapest offered tier that fits, not to the excluded one and not to fully unrouted", async () => {
      // fable (excluded) has room for 250k, so simply refusing to hold on
      // it must not also refuse the step-up this same guard does when
      // nothing was ever excluded (register.test.ts's "haiku outgrown"
      // tests): landing on fully-unrouted here would pay a cold write on
      // the session model for no reason, when sonnet already fits.
      const { hooks, $, setTier, setContext } = await startedOnFable();
      setContext(250_000);
      setTier("haiku", "low");
      const t = await turn(hooks, $, "tf-h1c");
      assert.notEqual(t.sent.model, "claude-fable-5-2");
      assert.equal(t.sent.model, "claude-sonnet-5-6");
      assert.match(t.text, /moved up only to sonnet/);
    });

    test("a bare go-ahead does not continue on the excluded tier", async () => {
      const { hooks, $ } = await startedOnFable();
      await hooks.get("turn.start")!(
        $,
        { text: "yes", turnId: "tf-h1d" },
        async (e: unknown) => e,
      );
      const chunks = await collect(
        hooks.get("turn.step")!(
          $,
          { turnId: "tf-h1d", index: 0 },
          (e: { model?: string }) => answeredBy(e.model ?? "claude-opus-5-6"),
        ),
      );
      const sent = (chunks[0] as unknown as { model?: string })?.model;
      void sent;
      const text = chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
      assert.doesNotMatch(text, /fable/i, "not carried over to the excluded tier");
    });

    test("a failed answer does not stay on the excluded tier", async () => {
      const { hooks, $, fail } = await startedOnFable();
      fail();
      const t = await turn(hooks, $, "tf-h1e");
      assert.notEqual(t.sent.model, "claude-fable-5-2");
      assert.doesNotMatch(t.text, /kept fable/);
    });

    test("a warm session model on the excluded tier is not held to, whatever leaving it costs", async () => {
      // On Pro this is the rule that matters: a session started on Fable
      // would otherwise stay there for its cache, on paid credits.
      for (const [env, model] of [
        [{ JEV_ROUTER_EXCLUDE: "opus" }, "claude-opus-5-6"],
        [{ JEV_ROUTER_PLAN: "pro" }, "claude-fable-5-2"],
      ] as const) {
        const { hooks, $, setTier, setContext } = await started(env, { store: new Map(), id: `sess-${model}` });
        setContext(150_000);
        await hooks.get("classic.SessionStart")!(
          $,
          { source: "resume", model, context_tokens: 150_000, prompt_cache_likely_expired: false },
          async (e: unknown) => e,
        );
        setTier("haiku", "low");
        assert.equal((await turn(hooks, $, "tf-m2")).sent.model, "claude-haiku-5-5", model);
      }
    });
  });

  test("the motivating case: fable capped at medium, everything else at high", async () => {
    const { hooks, $, setTier } = await started();
    await run(hooks, $, "ceiling high");
    await run(hooks, $, "ceiling medium fable");
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "tf3")).sent.effort, "medium");
    setTier("opus", "xhigh");
    assert.equal((await turn(hooks, $, "tf4")).sent.effort, "high");
    assert.match((await run(hooks, $, "")).text, /ceiling\s+high \(fable: medium\)/);
  });

  test("kept across a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-TIERS" };
    const first = await started({}, shared);
    await run(first.hooks, first.$, "tiers off fable");
    const again = await started({}, shared);
    assert.match((await run(again.hooks, again.$, "")).text, /tiers\s+haiku, sonnet, opus \(off: fable\)/);
    again.setTier("fable", "xhigh");
    const t = await turn(again.hooks, again.$, "tf5");
    assert.equal(t.sent.model, "claude-opus-5-6", "still off after the reload");
  });

  test("JEV_ROUTER_EXCLUDE seeds it, and the command overrides", async () => {
    const { hooks, $, setTier } = await started({ JEV_ROUTER_EXCLUDE: "fable" });
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "tf6")).sent.model, "claude-opus-5-6");
    await run(hooks, $, "tiers on fable");
    assert.equal((await turn(hooks, $, "tf7")).sent.model, "claude-fable-5-2");
  });

  test("JEV_ROUTER_EXCLUDE naming every tier turns none off: a turn has to run somewhere", async () => {
    const { hooks, $, setTier } = await started({ JEV_ROUTER_EXCLUDE: "haiku,sonnet,opus,fable" });
    assert.match((await run(hooks, $, "")).text, /tiers\s+haiku, sonnet, opus, fable/, "the fallback: everything is offered");
    setTier("opus", "medium");
    assert.equal((await turn(hooks, $, "tf8")).sent.model, "claude-opus-5-6");
  });
});

describe("register: a conversation's first request", () => {
  const started = async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };

  async function turn(
    hooks: Map<string, Function>,
    $: unknown,
    id: string,
    text = "plan the architecture",
  ) {
    await hooks.get("turn.start")!(
      $,
      { text, turnId: id },
      async (e: unknown) => e,
    );
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!(
        $,
        { turnId: id, index: 0 },
        (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        },
      ),
    );
    return {
      sent,
      text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""),
    };
  }

  test("fable at medium is sent as high before the engine has a response, and the line says so", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(null);
    setTier("fable", "medium");
    const first = await turn(hooks, $, "f1");
    assert.equal(first.sent.effort, "high");
    assert.match(first.text, /fable · high · score 3\.00 code · mobius-1 · 1st request runs medium as high · \d+ms/);
    const status = await hooks.get('command.run:{"command":"jev"}')!($, { args: "" });
    assert.match(status.text, /fable·high  score 3\.00 code · mobius-1; 1st request runs medium as high/);
  });

  test("the turn after starts from the medium the router asked for", async () => {
    const { hooks, $, setTier, setContext, asked } = await started();
    setContext(null);
    setTier("fable", "medium");
    await turn(hooks, $, "f2");
    setContext(50_000);
    const second = await turn(hooks, $, "f3", "go ahead");
    assert.equal(asked().at(-1)!.body.previous_effort, "medium", "what was asked, not what the first request ran");
    assert.equal(second.sent.effort, "medium");
  });

  test("a resumed session reports its context, so its first routed turn is not a first request", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(20_000);
    setTier("fable", "medium");
    const t = await turn(hooks, $, "f4");
    assert.equal(t.sent.effort, "medium");
    assert.match(t.text, /fable · medium/);
  });

  test("a compaction does not make the next request a first one (measured: medium runs as medium there)", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(50_000);
    setTier("fable", "medium");
    assert.equal((await turn(hooks, $, "f5")).sent.effort, "medium");
    await hooks.get("session.compact")!($, { trigger: "auto" }, async (e: unknown) => e);
    setContext(null);
    assert.equal((await turn(hooks, $, "f6")).sent.effort, "medium");
  });

  test("/clear starts a conversation whose first request is a first one again", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(50_000);
    setTier("fable", "medium");
    assert.equal((await turn(hooks, $, "f7")).sent.effort, "medium");
    await hooks.get("classic.SessionStart")!($, { source: "clear" }, async (e: unknown) => e);
    setContext(null);
    assert.equal((await turn(hooks, $, "f8")).sent.effort, "high");
  });

  test("the first-request fact survives a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FIRST" };
    const env = {};
    const before = load(env, shared);
    await before.hooks.get("session.start")!(before.$, {}, async (e: unknown) => e);
    before.setContext(null);
    before.setTier("fable", "medium");
    assert.equal((await turn(before.hooks, before.$, "r1", "plan it")).sent.effort, "high");
    const after = load(env, shared);
    await after.hooks.get("session.start")!(after.$, {}, async (e: unknown) => e);
    after.setContext(null);
    after.setTier("fable", "medium");
    assert.equal((await turn(after.hooks, after.$, "r2", "and more")).sent.effort, "medium");
  });

  test("a fable subagent's first step is sent as high, its later steps as asked", async () => {
    const { hooks, $, setTier } = await started();
    setTier("fable", "medium");
    const spawn = await hooks.get("agent.spawn")!(
      $,
      { prompt: "plan it", description: "plan it", subagentType: "Plan", fork: false },
      async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "agent-1" }),
    );
    assert.equal(spawn.model, "claude-fable-5-2");
    const step = async (id: string) => {
      let sent: { effort?: string } = {};
      await collect(
        hooks.get("turn.step")!(
          $,
          { turnId: id, index: 0, agentId: "agent-1" },
          (e: { model: string; effort: string }) => {
            sent = e;
            return answeredBy(e.model);
          },
        ),
      );
      return sent.effort;
    };
    assert.equal(await step("a1"), "high");
    assert.equal(await step("a2"), "medium");
  });
});

describe("register: one summary per reply", () => {
  const started = async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const notice =
    '<task-notification><task-id>abc</task-id><summary>Agent "reviewer" completed</summary></task-notification>';

  async function turn(
    hooks: Map<string, Function>,
    $: unknown,
    id: string,
    text: string,
    stopReason = "end_turn",
  ) {
    await hooks.get("turn.start")!($, { text, turnId: id }, async (e: unknown) => e);
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string }) =>
        answeredBy(e.model, stopReason),
      ),
    );
    return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
  }

  /** The main loop spawning a background agent the engine lists as agent-1. */
  const spawn = (hooks: Map<string, Function>, $: unknown, over: Record<string, unknown> = {}) =>
    hooks.get("agent.spawn")!(
      $,
      { prompt: "review it", description: "review it", subagentType: "general-purpose", fork: false, background: true, ...over },
      async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "agent-1" }),
    );

  test("a reply that spawned background work gets its summary when the work is done, once", async () => {
    const { hooks, $, setAgentStatus } = await started();
    setAgentStatus("running");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "r1" }, async (e: unknown) => e);
    await spawn(hooks, $);
    const first = (
      await collect(
        hooks.get("turn.step")!($, { turnId: "r1", index: 0 }, (e: { model: string }) => answeredBy(e.model)),
      )
    ).filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.doesNotMatch(first, /% cached\)/, "its agent is still running, so the reply is not over");
    setAgentStatus("completed");
    const woken = await turn(hooks, $, "r2", notice);
    assert.match(woken, /2 turns: opus, opus \(1 woken by tasks\)/);
    assert.match(woken, /agents: general-purpose opus/);
    assert.match(woken, /\$/);
    assert.equal(woken.match(/% cached\)/g)?.length, 1);
    // The summary was written; the next typed prompt starts a new reply.
    const next = await turn(hooks, $, "r3", "and now this");
    assert.match(next, /opus-5-6 ✓/);
    assert.doesNotMatch(next, /2 turns/);
  });

  test("a task that wakes a reply already summarised gets no second line or block, even after an unrouted turn", async () => {
    const { hooks, $, fail, setAgentStatus } = await started();
    setAgentStatus("completed");
    fail();
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "u1" }, async (e: unknown) => e);
    await spawn(hooks, $);
    const first = (
      await collect(hooks.get("turn.step")!($, { turnId: "u1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6")))
    ).filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.equal(first.match(/% cached\)/g)?.length, 1, "the reply is summarised");
    const woken = await turn(hooks, $, "u2", '<task-notification><task-id>agent-1</task-id><summary>Agent "reviewer" completed</summary></task-notification>');
    assert.doesNotMatch(woken, /^> /, "no route line");
    assert.doesNotMatch(woken, /% cached\)/, "no second summary");
  });

  test("an agent from an earlier reply does not hold a later reply's summary", async () => {
    const { hooks, $, setAgentStatus } = await started();
    setAgentStatus("running");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "e1" }, async (e: unknown) => e);
    await spawn(hooks, $);
    await collect(hooks.get("turn.step")!($, { turnId: "e1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    // Still running, and the person moves on.
    const later = await turn(hooks, $, "e2", "unrelated quick question");
    assert.match(later, /opus-5-6 ✓/);
  });

  test("a spawn the router leaves alone still belongs to the reply", async () => {
    const { hooks, $, setAgentStatus } = await started();
    setAgentStatus("running");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "f1" }, async (e: unknown) => e);
    await spawn(hooks, $, { model: "haiku" });
    const first = (
      await collect(
        hooks.get("turn.step")!($, { turnId: "f1", index: 0 }, (e: { model: string }) => answeredBy(e.model)),
      )
    ).filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.doesNotMatch(first, /% cached\)/);
  });

  test("a compaction mid-turn is not the end of the reply", async () => {
    const { hooks, $ } = await started();
    const mid = await turn(hooks, $, "c1", "long task", "compaction");
    assert.doesNotMatch(mid, /% cached\)/);
  });

  test("the engine's nudge continues the last decision without asking the router, and writes nothing", async () => {
    const { hooks, $, setTier, fetches } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "n1", "plan the migration");
    const asked = fetches();
    setTier("haiku", "low");
    let sent: { model?: string; effort?: string } = {};
    await hooks.get("turn.start")!(
      $,
      {
        text: "The user hasn't heard from you in a while — say in a few words what you're doing, then continue.",
        turnId: "n2",
      },
      async (e: unknown) => e,
    );
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: "n2", index: 0 }, (e: { model: string; effort: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    assert.equal(fetches(), asked, "the router is not asked about the nudge");
    assert.equal(sent.model, "claude-fable-5-2", "continues on the last decision");
    assert.equal(sent.effort, "xhigh");
    assert.equal(
      chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""),
      "reply",
      "no line, no summary: the engine prodded, the person did not ask",
    );
    const status = await hooks.get('command.run:{"command":"jev"}')!($, { args: "" });
    assert.match(status.text, /\[continuing\]/);
  });

  test("a nudge with nothing to continue leaves the session model alone, and the router unasked", async () => {
    const { hooks, $, fetches } = await started();
    const nudged = await turn(hooks, $, "n3", "The user hasn't heard from you in a while — say what you're doing.");
    assert.equal(fetches(), 0);
    assert.equal(nudged, "reply");
  });

  test("a nudge inside a reply that is still open is counted in its summary", async () => {
    const { hooks, $, setTier, setAgentStatus } = await started();
    setAgentStatus("running");
    setTier("fable", "xhigh");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "o1" }, async (e: unknown) => e);
    await spawn(hooks, $);
    await collect(hooks.get("turn.step")!($, { turnId: "o1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    await turn(hooks, $, "o2", "The user hasn't heard from you in a while — say what you're doing, then continue.");
    setAgentStatus("completed");
    const woken = await turn(hooks, $, "o3", notice);
    assert.match(woken, /3 turns: fable, fable, fable \(1 woken by tasks, 1 nudged\)/);
  });
});

describe("register: a session that was already running", () => {
  const started = async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });

  async function turn(hooks: Map<string, Function>, $: unknown, id: string, text = "implement it") {
    await hooks.get("turn.start")!($, { text, turnId: id }, async (e: unknown) => e);
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string; effort: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    return { sent, text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join("") };
  }

  test("a resumed session's first routed turn is priced against the session model's warm cache", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(150_000);
    await hooks.get("classic.SessionStart")!(
      $,
      { source: "resume", model: "claude-opus-5", context_tokens: 150_000, prompt_cache_likely_expired: false },
      async (e: unknown) => e,
    );
    setTier("haiku", "low");
    const t = await turn(hooks, $, "s1", "what is 2+2");
    assert.equal(t.sent.model, "claude-opus-5", "stays on the model with the warm cache");
    assert.match(t.text, /kept opus: haiku costs \$/);
  });

  test("the same rung on the ladder's own model is a switch too, and priced", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(200_000);
    await hooks.get("classic.SessionStart")!(
      $,
      { source: "resume", model: "claude-opus-5", context_tokens: 200_000, prompt_cache_likely_expired: false },
      async (e: unknown) => e,
    );
    setTier("opus", "medium");
    const t = await turn(hooks, $, "s2");
    assert.equal(t.sent.model, "claude-opus-5");
    assert.match(t.text, /kept claude-opus-5: claude-opus-5-6 costs \$/);
    // The resume's model is the session's now, whatever was read before it.
    assert.match((await run(hooks, $, "")).text, /session\s+claude-opus-5, still on it/);
  });

  test("an expired cache on resume is nothing to protect", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setContext(200_000);
    await hooks.get("classic.SessionStart")!(
      $,
      { source: "resume", model: "claude-opus-5", context_tokens: 200_000, prompt_cache_likely_expired: true },
      async (e: unknown) => e,
    );
    setTier("haiku", "low");
    // The session is still running on what the event names, with its cache
    // cold: staying is priced as a write too. At 200k haiku does not fit
    // anyway, so the turn stays on what is running.
    const t = await turn(hooks, $, "s3", "what is 2+2");
    assert.equal(t.sent.model, "claude-opus-5");
    assert.match(t.text, /kept opus: too long for haiku \(200k\)/);
  });

  test("/jev on after a stretch off prices the first routed turn against the session model", async () => {
    const kit = load();
    kit.setSessionModel("claude-opus-5");
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const { hooks, $, setTier, setContext } = kit;
    await run(hooks, $, "off");
    setContext(150_000);
    await run(hooks, $, "on");
    setTier("haiku", "low");
    const t = await turn(hooks, $, "s4", "what is 2+2");
    assert.equal(t.sent.model, "claude-opus-5");
    assert.match(t.text, /kept opus: haiku costs/);
  });

  test("/model mid-session moves what the next routed turn is priced against", async () => {
    const { hooks, $, setTier, setContext, setSessionModel } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "m1", "plan it");
    // The engine's session model moves with /model, as the switch reports.
    setSessionModel("claude-sonnet-5");
    await hooks.get("classic.PostModelSwitch")!(
      $,
      { from_model: "claude-opus-5-6", to_model: "claude-sonnet-5", source: "user" },
      async (e: unknown) => e,
    );
    setContext(150_000);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "m2", "what is 2+2");
    assert.equal(t.sent.model, "claude-sonnet-5", "the new session model's cache is what is warm");
    assert.match((await run(hooks, $, "")).text, /session\s+claude-sonnet-5, still on it/);
  });

  test("/clear forgets what was running", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "s5", "plan it");
    await hooks.get("classic.SessionStart")!($, { source: "clear" }, async (e: unknown) => e);
    setContext(null);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "s6", "2+2");
    assert.equal(t.sent.model, "claude-haiku-5-5", "nothing to hold to");
  });

  test("a 300k turn is never sent to haiku, even when the prompt names it", async () => {
    const { hooks, $, setTier, setContext } = await started();
    setTier("fable", "xhigh");
    await turn(hooks, $, "w1", "plan it");
    setContext(300_000);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "w2", "what is 2+2");
    assert.equal(t.sent.model, "claude-fable-5-2");
    assert.match(t.text, /kept fable: too long for haiku \(300k\)/);
    const forced = await turn(hooks, $, "w3", "use haiku for this");
    assert.equal(forced.sent.model, "claude-fable-5-2");
  });

  test("a [1m] session model is the ladder's model, spelled the engine's way", async () => {
    const kit = load();
    kit.setSessionModel("claude-opus-5-6[1m]");
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const { hooks, $, setTier, setContext } = kit;
    setContext(200_000);
    setTier("opus", "medium");
    const t = await turn(hooks, $, "m3");
    assert.equal(t.sent.model, "claude-opus-5-6[1m]", "nothing changes under the loop");
    assert.doesNotMatch(t.text, /kept/);
  });

  test("what the session spends is counted while routing is off", async () => {
    const { hooks, $ } = await started();
    await run(hooks, $, "off");
    await collect(
      hooks.get("turn.step")!($, { turnId: "s7", index: 0 }, () => answeredBy("claude-opus-5-6")),
    );
    await run(hooks, $, "on");
    assert.match((await run(hooks, $, "")).text, /spent\s+\$0\.\d+ this session/);
  });
});

describe("register: a reload of the module", () => {
  const boot = async (shared: { store: Map<string, unknown>; id: string }) => {
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });

  async function turn(hooks: Map<string, Function>, $: unknown, id: string, text = "plan it") {
    await hooks.get("turn.start")!($, { text, turnId: id }, async (e: unknown) => e);
    let sent: { model?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    return { sent, text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join("") };
  }

  test("history, spend and the held tier survive a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-A" };
    const before = await boot(shared);
    before.setTier("fable", "xhigh");
    await turn(before.hooks, before.$, "a1");
    const spentBefore = (await run(before.hooks, before.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];
    assert.ok(spentBefore);

    // The module is reloaded: a new register, the same store and session.
    // session.start does not fire again on a reload, so the next hook restores.
    await new Promise((r) => setTimeout(r, 5));
    const after = load(undefined, shared);
    const status = (await run(after.hooks, after.$, "")).text;
    assert.match(status, /fable·xhigh .* plan it/, "the history is back");
    assert.match(status, new RegExp(`spent\\s+\\${spentBefore}`), "and the spend");
    after.setContext(150_000);
    after.setTier("haiku", "low");
    const t = await turn(after.hooks, after.$, "a2", "what is 2+2");
    assert.equal(t.sent.model, "claude-fable-5-2", "held to the tier that is warm, not reset");
    assert.match(t.text, /kept fable: haiku costs/);
  });

  test("/jev ceiling and /jev quiet survive a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-B" };
    const before = await boot(shared);
    await run(before.hooks, before.$, "ceiling medium fable");
    await run(before.hooks, before.$, "quiet");
    await new Promise((r) => setTimeout(r, 5));
    const after = load(undefined, shared);
    const status = (await run(after.hooks, after.$, "")).text;
    assert.match(status, /ceiling\s+xhigh \(fable: medium\)/);
    assert.match(status, /announce\s+off/);
  });

  test("another session's snapshot is not restored", async () => {
    const store = new Map<string, unknown>();
    const before = await boot({ store, id: "sess-C" });
    before.setTier("fable", "xhigh");
    await turn(before.hooks, before.$, "c1");
    const other = await boot({ store, id: "sess-D" });
    assert.match((await run(other.hooks, other.$, "")).text, /No turns yet/);
  });

  test("a snapshot that is not one of ours is ignored, and the router starts over", async () => {
    const store = new Map<string, unknown>([["session:sess-E", { v: 999, junk: true }]]);
    const kit = await boot({ store, id: "sess-E" });
    assert.match((await run(kit.hooks, kit.$, "")).text, /No turns yet/);
    kit.setTier("opus", "medium");
    assert.equal((await turn(kit.hooks, kit.$, "e1")).sent.model, "claude-opus-5-6");
  });

  test("a store that refuses to save does not cost the turn", async () => {
    const store = new Map<string, unknown>();
    const kit = await boot({ store, id: "sess-F" });
    (kit.$ as { store: { set: unknown } }).store.set = async () => {
      throw new Error("store over 4 MiB");
    };
    kit.setTier("opus", "medium");
    assert.equal((await turn(kit.hooks, kit.$, "f1")).sent.model, "claude-opus-5-6");
  });

  test("a reload in the middle of a turn keeps the rest of that turn routed, with one line", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-M" };
    const before = await boot(shared);
    before.setTier("fable", "xhigh");
    await before.hooks.get("turn.start")!(before.$, { text: "plan it", turnId: "m1" }, async (e: unknown) => e);
    const first = await collect(
      before.hooks.get("turn.step")!(before.$, { turnId: "m1", index: 0 }, (e: { model: string }) =>
        answeredBy(e.model, "tool_use"),
      ),
    );
    assert.match(first.filter((c) => c.kind === "text").map((c) => c.text).join(""), /✳️/);

    await new Promise((r) => setTimeout(r, 5));
    const after = load(undefined, shared);
    let sent: { model?: string; effort?: string } = {};
    const rest = await collect(
      after.hooks.get("turn.step")!(after.$, { turnId: "m1", index: 1 }, (e: { model: string; effort: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    const out = rest.filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.equal(sent.model, "claude-fable-5-2", "still routed after the reload");
    assert.doesNotMatch(out, /✳️/, "the route line is not written a second time");
    assert.match(out, /fable-5-2 ✓/, "and the reply is summarised");
  });

  test("a reload mid-agent does not treat the agent's next request as its first", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-N" };
    const before = await boot(shared);
    before.setTier("fable", "medium");
    await before.hooks.get("agent.spawn")!(
      before.$,
      { prompt: "plan it", description: "plan it", subagentType: "Plan", fork: false },
      async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "agent-1" }),
    );
    const step = async (kit: typeof before, id: string) => {
      let sent: { effort?: string } = {};
      await collect(
        kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, agentId: "agent-1" }, (e: { model: string; effort: string }) => {
          sent = e;
          return answeredBy(e.model);
        }),
      );
      return sent.effort;
    };
    assert.equal(await step(before, "x1"), "high", "first request: medium runs as high");
    await new Promise((r) => setTimeout(r, 5));
    const after = load(undefined, shared);
    assert.equal(await step(after, "x2"), "medium", "after the reload, the router's ask");
  });

  test("only the last twenty sessions are kept", async () => {
    const store = new Map<string, unknown>();
    for (let i = 0; i < 25; i++) store.set(`session:old-${i}`, { v: 1 });
    store.set("unrelated", 1);
    const kit = await boot({ store, id: "sess-G" });
    kit.setTier("opus", "medium");
    await turn(kit.hooks, kit.$, "g1");
    const sessions = [...store.keys()].filter((k) => k.startsWith("session:"));
    assert.equal(sessions.length, 20);
    assert.ok(store.has("session:sess-G"));
    assert.ok(store.has("session:old-24"), "the newest old ones stay");
    assert.ok(!store.has("session:old-0"), "the oldest go");
    assert.ok(store.has("unrelated"), "keys that are not snapshots are left alone");
  });
});

describe("register: audit regressions (2026-09-23)", () => {
  const boot = async (
    env: Record<string, string | undefined> = {},
    shared = { store: new Map<string, unknown>(), id: "sess-R" },
  ) => {
    const kit = load({ ...env }, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return { ...kit, shared };
  };
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const text = (chunks: { kind: string; text?: string }[]) =>
    chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");

  async function turn(hooks: Map<string, Function>, $: unknown, id: string, prompt = "plan it") {
    await hooks.get("turn.start")!($, { text: prompt, turnId: id }, async (e: unknown) => e);
    let sent: { model?: string; effort?: string } = {};
    const chunks = await collect(
      hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string; effort: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    return { sent, text: text(chunks) };
  }

  test("a hold never keeps a turn on a tier it no longer fits", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(1_000);
    setTier("haiku", "low");
    assert.equal((await turn(hooks, $, "w1", "2+2")).sent.model, "claude-haiku-5-5");
    setContext(190_000);
    setTier("opus");
    const t = await turn(hooks, $, "w2", "now implement it");
    assert.equal(t.sent.model, "claude-sonnet-5-6", "haiku takes 200k; the doubt about opus still stands, so only one step up");
    assert.match(t.text, /haiku too long, moved up only to sonnet/);
  });

  test("haiku outgrown with the router still on haiku steps up instead of running unrouted", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(1_000);
    setTier("haiku", "low");
    await turn(hooks, $, "hh1", "2+2");
    setContext(190_000);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "hh2", "3+3");
    assert.equal(t.sent.model, "claude-sonnet-5-6");
    assert.match(t.text, /haiku too long, moved up only to sonnet/);
  });

  test("a go-ahead that outgrows haiku never steps into an excluded tier", async () => {
    const { hooks, $, setTier, setContext } = await boot({ JEV_ROUTER_EXCLUDE: "sonnet" });
    setContext(1_000);
    setTier("haiku", "low");
    await turn(hooks, $, "ex1", "2+2");
    setContext(190_000);
    const t = await turn(hooks, $, "ex2", "yes");
    assert.equal(t.sent.model, "claude-opus-5-6", "sonnet is excluded, so the next offered tier");
  });

  test("the step-up line names the router's pick only when it differs, and keeps a named tier as your pick", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(1_000);
    setTier("haiku", "low");
    await turn(hooks, $, "lb1", "2+2");
    setContext(190_000);
    setTier("haiku", "low");
    const same = await turn(hooks, $, "lb2", "3+3");
    assert.match(same.text, /haiku too long, moved up only to sonnet/);
    assert.doesNotMatch(same.text, /Jev wanted haiku/);
    const named = await turn(hooks, $, "lb3", "use haiku for this");
    // Haiku was named but did not fit: the line says what was named, and
    // never calls sonnet the person's pick.
    assert.match(named.text, /you picked haiku/);
    assert.doesNotMatch(named.text, /your pick/);
  });

  test("a resume into another session starts from that session's own state", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FIRST-CONV" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setContext(1_000);
    kit.setTier("haiku", "low");
    await turn(kit.hooks, kit.$, "rs1", "2+2");
    // /resume another conversation: opus, 300k, cache warm.
    shared.id = "sess-OTHER-CONV";
    kit.setSessionModel("claude-opus-5-6");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5-6", context_tokens: 300_000 }, async (e: unknown) => e);
    kit.setContext(300_000);
    kit.setTier("haiku", "low");
    const t = await turn(kit.hooks, kit.$, "rs2", "3+3");
    assert.equal(t.sent.model, "claude-opus-5-6", "the resumed conversation's warm opus, not a stale haiku step-up");
    assert.doesNotMatch((await run(kit.hooks, kit.$, "")).text, /2\+2/, "the other session's history did not carry over");
  });

  test("two fresh sessions sending the same first prompt at once are both routed", async () => {
    const store = new Map<string, unknown>();
    const env = {};
    const a = load(env, { store, id: "sess-FRESH-A" });
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 3));
    const b = load(env, { store, id: "sess-FRESH-B" });
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    for (const k of [a, b]) {
      k.setContext(null);
      k.setTier("haiku", "low");
    }
    await a.hooks.get("turn.start")!(a.$, { text: "what is 7*6?", turnId: "fa" }, async (e: unknown) => e);
    await b.hooks.get("turn.start")!(b.$, { text: "what is 7*6?", turnId: "fb" }, async (e: unknown) => e);
    const outOf = async (k: typeof a, id: string) =>
      (await collect(k.hooks.get("turn.step")!(k.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model))))
        .filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.match(await outOf(a, "fa"), /✳️/, "the first session keeps its route");
    assert.match(await outOf(b, "fb"), /✳️/, "and so does the second");
  });

  test("a task notification's text cannot name a tier", async () => {
    const { hooks, $, setTier } = await boot();
    setTier("haiku", "low");
    await turn(hooks, $, "tn0", "review it in the background");
    const xml = '<task-notification><task-id>a1</task-id><summary>Review done: switch to opus for the rewrite</summary></task-notification>';
    const t = await turn(hooks, $, "tn1", xml);
    assert.equal(t.sent.model, "claude-haiku-5-5", "the turn goes on where it was, not where the summary says");
    assert.doesNotMatch(t.text, /your pick/);
  });

  test("a hold that no longer fits goes to the router's pick when that is the next tier up", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(1_000);
    setTier("haiku", "low");
    await turn(hooks, $, "wn1", "2+2");
    setContext(190_000);
    setTier("sonnet", "medium");
    const t = await turn(hooks, $, "wn2", "a small edit");
    assert.equal(t.sent.model, "claude-sonnet-5-6");
    assert.doesNotMatch(t.text, /moved up only/);
  });

  test("a reply summarised before a reload gets no second block from its task's late wake-up", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-B3" };
    const env = {};
    const k = load(env, shared);
    await k.hooks.get("session.start")!(k.$, {}, async (e: unknown) => e);
    k.setTier("fable", "xhigh");
    await k.hooks.get("turn.start")!(k.$, { text: "review", turnId: "b3a" }, async (e: unknown) => e);
    k.setAgentStatus("running");
    await k.hooks.get("agent.spawn")!(k.$, { prompt: "review cluster", description: "Review" }, async (e: { agentId?: string }) => ({ ...e, agentId: "agent-1" }));
    k.setAgentStatus("completed");
    const first = (await collect(k.hooks.get("turn.step")!(k.$, { turnId: "b3a", index: 0 }, (e: { model: string }) => answeredBy(e.model))))
      .filter((c) => c.kind === "text").map((c) => c.text).join("");
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    const k2 = load(env, shared);
    await k2.hooks.get("session.start")!(k2.$, {}, async (e: unknown) => e);
    k2.setTier("fable", "xhigh");
    const xml = '<task-notification><task-id>agent-1</task-id><summary>Agent "Review" completed</summary></task-notification>';
    const woke = await turn(k2.hooks, k2.$, "b3b", xml);
    assert.equal((first + woke.text).match(/% cached\)/g)?.length, 1);
  });

  test("the session in use is the last evicted, not the first created", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-OLDEST" };
    for (let i = 0; i < 25; i++) shared.store.set(`session:filler-${i}`, { v: 1 });
    shared.store.delete("session:filler-0");
    shared.store.set("session:sess-OLDEST", { v: 1 });
    for (let i = 0; i < 25; i++) shared.store.set(`session:filler-${i}`, { v: 1 });
    const k = load(undefined, { store: new Map([["session:sess-OLDEST", { v: 1 }], ...[...shared.store.entries()].filter(([key]) => key !== "session:sess-OLDEST")]), id: "sess-OLDEST" });
    await k.hooks.get("session.start")!(k.$, {}, async (e: unknown) => e);
    k.setTier("opus", "medium");
    await turn(k.hooks, k.$, "ev1", "implement it");
    const keys = [...(await k.$.store.keys())].filter((key) => key.startsWith("session:"));
    assert.equal(keys.at(-1), "session:sess-OLDEST", "moved to the end on its first save");
    assert.ok(keys.includes("session:sess-OLDEST"), "not evicted");
  });

  test("a turn claim another process overwrote between the read and the write is ceded", async () => {
    const kit = load(undefined, { store: new Map(), id: "sess-RACE" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const set = kit.$.store.set;
    kit.$.store.set = async (k: string, v: unknown) => {
      await set(k, v);
      // Another process, loaded later, claims the same turn right after.
      if (k.startsWith("turn:")) await set(k, { birth: Date.now() + 1e6, at: Date.now() });
    };
    kit.setTier("opus", "medium");
    const t = await turn(kit.hooks, kit.$, "race1", "implement it");
    assert.equal(t.sent.model, undefined, "left to the other process");
    assert.doesNotMatch(t.text, /✳️/);
  });

  test("a snapshot that cannot be rewritten is put back, not lost", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-KEEP" };
    const first = load(undefined, shared);
    await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
    first.setTier("opus", "medium");
    await turn(first.hooks, first.$, "k1", "implement the parser");
    const saved = JSON.stringify(shared.store.get("session:sess-KEEP"));
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    const again = load(undefined, shared);
    const set = again.$.store.set;
    // The grown snapshot no longer fits; the old one still does.
    again.$.store.set = async (k: string, v: unknown) => {
      if (k === "session:sess-KEEP" && JSON.stringify(v).includes("and the tests"))
        throw new Error("over the size cap");
      return set(k, v);
    };
    await again.hooks.get("session.start")!(again.$, {}, async (e: unknown) => e);
    again.setTier("opus", "medium");
    await turn(again.hooks, again.$, "k2", "and the tests");
    assert.ok(shared.store.has("session:sess-KEEP"), "still there");
    assert.match(JSON.stringify(shared.store.get("session:sess-KEEP")), /implement the parser/);
    void saved;
  });

  test("an unknown /jev argument lists the commands", async () => {
    const { hooks, $ } = await boot();
    const text = (await run(hooks, $, "prices")).text;
    assert.match(text, /price \[on\|off\]/);
    assert.match(text, /tiers \[on\|off <tier>\]/);
  });

  test("a go-ahead does not continue onto a tier the turn no longer fits", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(1_000);
    setTier("haiku", "low");
    assert.equal((await turn(hooks, $, "g1", "2+2")).sent.model, "claude-haiku-5-5");
    setContext(190_000);
    const t = await turn(hooks, $, "g2", "yes");
    assert.equal(t.sent.model, "claude-sonnet-5-6", "the cheapest tier that fits, not an unrouted turn");
    assert.match(t.text, /haiku too long, moved up only to sonnet/);
  });

  test("a compaction in the middle of a turn keeps that turn routed and summarised", async () => {
    const { hooks, $, setTier } = await boot();
    setTier("fable", "xhigh");
    await hooks.get("turn.start")!($, { text: "plan it", turnId: "c1" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "c1", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    await hooks.get("session.compact")!($, { trigger: "auto" }, async (e: unknown) => e);
    let sent: { model?: string } = {};
    const last = await collect(
      hooks.get("turn.step")!($, { turnId: "c1", index: 1 }, (e: { model: string }) => {
        sent = e;
        return answeredBy(e.model);
      }),
    );
    assert.equal(sent.model, "claude-fable-5-2");
    assert.match(text(last), /fable-5-2 ✓/);
  });

  test("a subagent's compaction leaves the main loop alone", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setTier("fable", "xhigh");
    await turn(hooks, $, "s1");
    await hooks.get("session.compact")!($, { trigger: "auto", agentId: "agent-1" }, async (e: unknown) => e);
    setContext(150_000);
    setTier("haiku", "low");
    const t = await turn(hooks, $, "s2", "2+2");
    assert.equal(t.sent.model, "claude-fable-5-2", "still held to what is warm");
  });

  test("/clear saves under the new session's id, leaving the old one's intact", async () => {
    const { hooks, $, setTier, shared } = await boot();
    setTier("fable", "xhigh");
    await turn(hooks, $, "k1");
    // Its content, not when it was written: /clear saves the old session as
    // it stands before leaving it.
    const content = () => JSON.stringify({ ...(shared.store.get("session:sess-R") as object), savedAt: 0 });
    const before = content();
    shared.id = "sess-R2";
    await hooks.get("classic.SessionStart")!($, { source: "clear" }, async (e: unknown) => e);
    setTier("opus", "medium");
    await turn(hooks, $, "k2", "something new");
    assert.equal(content(), before);
    assert.ok(shared.store.has("session:sess-R2"));
  });

  test("/clear works whenever the engine rotates the id: after the event too", async () => {
    const { hooks, $, setTier, shared } = await boot();
    setTier("fable", "xhigh");
    await turn(hooks, $, "l1");
    const content = () => JSON.stringify({ ...(shared.store.get("session:sess-R") as object), savedAt: 0 });
    const before = content();
    await hooks.get("classic.SessionStart")!($, { source: "clear" }, async (e: unknown) => e);
    shared.id = "sess-R3";
    setTier("opus", "medium");
    await turn(hooks, $, "l2", "something new");
    assert.equal(content(), before);
    assert.ok(shared.store.has("session:sess-R3"));
  });

  test("a /clear whose id never rotates is not undone by restoring the old state", async () => {
    const { hooks, $, setTier } = await boot();
    setTier("fable", "xhigh");
    await turn(hooks, $, "u1", "plan the old thing");
    await hooks.get("classic.SessionStart")!($, { source: "clear" }, async (e: unknown) => e);
    const status = (await run(hooks, $, "")).text;
    assert.match(status, /No turns yet/);
  });

  test("a copy that loads claims at once: the old one asks the router no more, even on the next turn", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-CL" };
    const env = {};
    const old = load(env, shared);
    await old.hooks.get("session.start")!(old.$, {}, async (e: unknown) => e);
    old.setTier("opus", "medium");
    await turn(old.hooks, old.$, "c0", "implement it");
    await new Promise((r) => setTimeout(r, 5));
    const fresh = load(env, shared);
    // The engine sends a reloaded module its own session.start.
    await fresh.hooks.get("session.start")!(fresh.$, {}, async (e: unknown) => e);
    fresh.setTier("opus", "medium");
    const asked = old.fetches();
    await old.hooks.get("turn.start")!(old.$, { text: "and tests", turnId: "c1" }, (e: unknown) =>
      fresh.hooks.get("turn.start")!(fresh.$, e, async (x: unknown) => x),
    );
    assert.equal(old.fetches(), asked, "the old copy stood aside on the very first turn");
    assert.equal(fresh.fetches(), 1);
  });

  test("/jev reaches the owner, not an older copy's frozen state", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-CMD" };
    const env = {};
    const old = load(env, shared);
    await old.hooks.get("session.start")!(old.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const fresh = load(env, shared);
    await fresh.hooks.get("session.start")!(fresh.$, {}, async (e: unknown) => e);
    const cmd = (args: string) =>
      old.hooks.get('command.run:{"command":"jev"}')!(old.$, { args }, (e: unknown) =>
        fresh.hooks.get('command.run:{"command":"jev"}')!(fresh.$, e, async () => ({ text: "nobody" })),
      );
    await cmd("off");
    // Routing is off in the copy that routes.
    fresh.setTier("opus", "medium");
    let sent: { model?: string } = {};
    await fresh.hooks.get("turn.start")!(fresh.$, { text: "x", turnId: "o1" }, async (e: unknown) => e);
    await collect(fresh.hooks.get("turn.step")!(fresh.$, { turnId: "o1", index: 0, model: "m" }, (e: { model: string }) => {
      sent = e;
      return answeredBy(e.model);
    }));
    assert.equal(sent.model, "m", "/jev off reached the owner");
  });

  test("two copies neither of which can claim still write one line and one summary", async () => {
    // What the desktop app showed after a clean restart: two copies acting,
    // one saving nowhere. No session id, and no shared runtime marker, so
    // neither ownership check can separate them; the output must dedupe.
    const shared = { store: new Map<string, unknown>(), id: "" };
    const env = {};
    const outer = load(env, shared);
    const inner = load(env, shared);
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    for (const k of [outer, inner]) {
      await k.hooks.get("session.start")!(k.$, {}, async (e: unknown) => e);
      k.setTier("opus", "medium");
    }
    await outer.hooks.get("turn.start")!(outer.$, { text: "implement it", turnId: "n1" }, (e: unknown) =>
      inner.hooks.get("turn.start")!(inner.$, e, async (x: unknown) => x),
    );
    const out = (
      await collect(
        outer.hooks.get("turn.step")!(outer.$, { turnId: "n1", index: 0 }, (e: { model: string }) =>
          inner.hooks.get("turn.step")!(inner.$, e, (x: { model: string }) => answeredBy(x.model)),
        ),
      )
    )
      .filter((c) => c.kind === "text")
      .map((c) => c.text)
      .join("");
    assert.equal(out.match(/✳️/g)?.length, 1, "one route line");
    assert.equal(out.match(/% cached\)/g)?.length, 1, "one summary");
  });

  test("copies reading different session ids in the same process still write one line and one summary, the newest's", async () => {
    // What the desktop app showed 2026-09-23 after resuming a conversation
    // under a new id: a copy still reading the old id routed every turn too,
    // with its own the router call, so each reply carried two or three lines. This
    // is the common shape of that bug: a module reload in one process, which
    // `superseded`/`ownsSession` (sharing `globalThis`) resolve regardless of
    // what each copy's turn claim key looks like.
    const store = new Map<string, unknown>();
    const env = {};
    const stale = load(env, { store, id: "sess-OLD" });
    await stale.hooks.get("session.start")!(stale.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const fresh = load(env, { store, id: "sess-NEW" });
    await fresh.hooks.get("session.start")!(fresh.$, {}, async (e: unknown) => e);
    // Same runtime: both copies share `globalThis.__jevRouterNewest`.
    stale.setTier("fable", "xhigh");
    fresh.setTier("opus", "medium");
    // `turn.start` calls both, stale first — but `superseded()` catches it
    // there before it ever reaches a turn claim, since it shares
    // `runtime.__jevRouterNewest` with fresh and reads a higher stamp.
    for (const k of [stale, fresh])
      await k.hooks.get("turn.start")!(k.$, { text: "restarted, do another audit", turnId: "d1" }, async (e: unknown) => e);
    const outOf = async (k: typeof stale) =>
      (await collect(k.hooks.get("turn.step")!(k.$, { turnId: "d1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6"))))
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join("");
    const out = (await outOf(stale)) + (await outOf(fresh));
    assert.equal(out.match(/✳️/g)?.length, 1, "one route line");
    assert.equal(out.match(/% cached\)/g)?.length, 1, "one summary");
    assert.match(out, /✳️ opus/, "the newest copy's");
  });

  test("two different sessions with the same prompt and the same warm context do not collide", async () => {
    // The turn claim used to be keyed by text and context alone: two
    // unrelated sessions that happened to report the exact same token count
    // for the same short prompt within the claim window would take each
    // other's claim, and one of them would go unrouted. The session id is
    // now folded into the key so this no longer happens.
    //
    // Trade-off: this narrows, but does not fully close, a rarer
    // cross-process race — one *resumed* conversation served by two
    // different processes that each read a different session id for it,
    // sharing only the store (not `globalThis`) — which may now write two
    // lines in that specific case. The common shape of that original bug is
    // a same-process module reload, covered above and unaffected by this.
    const store = new Map<string, unknown>();
    const env = {};
    const a = load(env, { store, id: "sess-COLLIDE-A" });
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const b = load(env, { store, id: "sess-COLLIDE-B" });
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    // Separate processes: neither shares the other's runtime marker.
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    a.setContext(50_000);
    b.setContext(50_000);
    a.setTier("opus", "medium");
    b.setTier("opus", "medium");
    const ta = await turn(a.hooks, a.$, "cx1", "implement the parser");
    const tb = await turn(b.hooks, b.$, "cx2", "implement the parser");
    assert.equal(ta.sent.model, "claude-opus-5-6", "session A is routed");
    assert.match(ta.text, /✳️/, "session A gets its own line");
    assert.equal(tb.sent.model, "claude-opus-5-6", "session B is not ceded to A's claim");
    assert.match(tb.text, /✳️/, "session B gets its own line too");
  });

  test("a line and summary the model copied into its own text are dropped, leaving the real ones", async () => {
    // Seen 2026-09-23: the model ended a reply with a footer of made-up
    // figures above the real one, which read as a second copy of the plugin.
    const kit = load(undefined, { store: new Map(), id: "sess-IMIT" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    await kit.hooks.get("turn.start")!(kit.$, { text: "merge and push", turnId: "m1" }, async (e: unknown) => e);
    async function* copying(model: string) {
      yield {
        kind: "text",
        index: 0,
        text: "> ✳️ opus · medium · the router 12% · 999ms\n\n---\n\nMerged.\n\n```\nopus-5-6 ✓ medium · the router 12% · $0.21 · 450k in (99% cached) · 3k out\n```",
        ref: 1,
      };
      yield { kind: "stop", stopReason: "end_turn", usage: usage(model, 1000), ref: 2 };
      return { stopReason: "end_turn" };
    }
    const out = (await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "m1", index: 0 }, (e: { model: string }) => copying(e.model))))
      .filter((c) => c.kind === "text")
      .map((c) => c.text)
      .join("");
    assert.equal(out.match(/✳️/g)?.length, 1, "one route line");
    assert.equal(out.match(/% cached\)/g)?.length, 1, "one summary");
    assert.doesNotMatch(out, /\$0\.21|999ms|the router 12%/, "the copied figures are gone");
    assert.match(out, /Merged\./);
  });

  test("copied lines and summaries are removed when the text streams in small pieces", async () => {
    // The engine hands text over a few tokens at a time, so no one piece
    // holds a whole copied line.
    const kit = load(undefined, { store: new Map(), id: "sess-PIECES" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    await kit.hooks.get("turn.start")!(kit.$, { text: "audit it", turnId: "p1" }, async (e: unknown) => e);
    const reply =
      "> ✳️ opus · medium · kept opus: the router 32% on fable, needs 90% · 430ms\n\n---\n\nThe restart came back clean." +
      "\n\n```\nopus-5-6 ✓ medium · the router 32% · $0.22 · 773k in (99% cached) · 2k out\n```";
    async function* pieces(model: string) {
      for (let i = 0; i < reply.length; i += 3) yield { kind: "text", index: 0, text: reply.slice(i, i + 3), ref: 1 + i };
      yield { kind: "stop", stopReason: "end_turn", usage: usage(model, 1000), ref: 9999 };
      return { stopReason: "end_turn" };
    }
    const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "p1", index: 0 }, (e: { model: string }) => pieces(e.model)));
    const out = chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.equal(out.match(/✳️/g)?.length, 1, "one route line");
    assert.equal(out.match(/% cached\)/g)?.length, 1, "one summary");
    assert.doesNotMatch(out, /430ms|\$0\.22/, "the copied figures are gone");
    assert.match(out, /---\n\nThe restart came back clean\.\n\n```\n/, "the reply is whole, then the real summary");
    assert.ok(chunks.filter((c) => c.kind === "text").every((c) => c.ref !== undefined || /% cached\)/.test(c.text)), "pieces keep the engine's refs");
  });

  test("a task notification continues the reply's route without asking the router, and counts as woken", async () => {
    const kit = load(undefined, { store: new Map(), id: "sess-NOTIFY" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("fable", "xhigh");
    await turn(kit.hooks, kit.$, "n1", "review the cluster in the background");
    const asked = kit.fetches();
    const xml = '<task-notification><task-id>abc</task-id><summary>Agent "reviewer" completed</summary></task-notification>';
    kit.setTier("haiku", "low");
    const t = await turn(kit.hooks, kit.$, "n2", xml);
    assert.equal(kit.fetches(), asked, "the router was not asked about the XML");
    assert.equal(t.sent.model, "claude-fable-5-2", "the reply's own route continues");
    assert.doesNotMatch(t.text, /✳️/, "no second line under the open reply");
    // A task no summarised reply spawned: its wake-up is a reply of its own.
    assert.match(t.text, /fable-5-2 ✓ xhigh/, "summarised on what answered");
    assert.match((await run(kit.hooks, kit.$, "")).text, /\[task finished\] Agent "reviewer" completed/);
  });

  test("a turn still running saves its state at most every few seconds; the end always saves", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-SAVES" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    let sets = 0;
    const set = kit.$.store.set;
    kit.$.store.set = async (k: string, v: unknown) => {
      if (k.startsWith("session:")) sets++;
      return set(k, v);
    };
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement it", turnId: "s1" }, async (e: unknown) => e);
    for (let i = 0; i < 10; i++)
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "s1", index: i }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const midTurn = sets;
    assert.ok(midTurn <= 3, `the line's save and one throttled save, not one per step: ${midTurn}`);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "s1", index: 10 }, (e: { model: string }) => answeredBy(e.model)));
    assert.ok(sets > midTurn, "the end of the turn saves");
    const saved = JSON.stringify(shared.store.get("session:sess-SAVES"));
    assert.match(saved, /implement it/);
  });

  test("an upgrade that would cost more than the limit over staying is held, and says so", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setTier("opus");
    await turn(hooks, $, "u1", "implement it");
    setContext(250_000);
    setTier("fable", "xhigh");
    const t = await turn(hooks, $, "u2", "now plan the migration");
    assert.equal(t.sent.model, "claude-opus-5-6", "kept on the warm tier");
    assert.match(t.text, /kept opus: fable costs \$4\.06 vs \$0\.\d+, over the \$1\.00 limit/);
  });

  test("an upgrade under the limit goes through; a small context is cheap to move", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setTier("opus");
    await turn(hooks, $, "c1", "implement it");
    setContext(20_000);
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "c2", "now plan the migration")).sent.model, "claude-fable-5-2");
  });

  test("the upgrade limit is set by JEV_ROUTER_UPGRADE_MAX, and a named tier ignores it", async () => {
    const raised = await boot({ JEV_ROUTER_UPGRADE_MAX: "10" });
    raised.setTier("opus");
    await turn(raised.hooks, raised.$, "r1", "implement it");
    raised.setContext(250_000);
    raised.setTier("fable", "xhigh");
    assert.equal((await turn(raised.hooks, raised.$, "r2", "now plan the migration")).sent.model, "claude-fable-5-2");

    const named = await boot();
    named.setTier("opus");
    await turn(named.hooks, named.$, "n1", "implement it");
    named.setContext(250_000);
    assert.equal((await turn(named.hooks, named.$, "n2", "use fable to plan the migration")).sent.model, "claude-fable-5-2");
  });

  test("a the router timeout on a fable session keeps fable warm, so nothing is rewritten either way", async () => {
    const { hooks, $, setTier, setContext, fail } = await boot();
    setContext(20_000);
    setTier("fable", "xhigh");
    assert.equal((await turn(hooks, $, "w1", "plan the migration")).sent.model, "claude-fable-5-2");
    setContext(250_000);
    fail();
    const failed = await turn(hooks, $, "w2", "2");
    assert.equal(failed.sent.model, "claude-fable-5-2", "no drop to the session model's cold cache");
    setTier("haiku", "low");
    const t = await turn(hooks, $, "w3", "3");
    assert.equal(t.sent.model, "claude-fable-5-2", "still priced from fable, where the cache is");
    assert.match(t.text, /kept fable: /);
  });

  test("with nothing the router routed yet, a failure leaves the turn to the session model", async () => {
    const { hooks, $, fail } = await boot();
    fail();
    const t = await turn(hooks, $, "nf1", "first prompt");
    assert.equal(t.sent.model, undefined);
    assert.match(t.text, /not routed/);
  });

  test("two sessions typing the same short prompt in the same minute are both routed", async () => {
    // The turn claim is keyed by text and context, so "yes" in one session
    // does not take the other's "yes".
    const store = new Map<string, unknown>();
    const env = {};
    const a = load(env, { store, id: "sess-A" });
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 3));
    const b = load(env, { store, id: "sess-B" });
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    a.setContext(40_000);
    b.setContext(90_000);
    a.setTier("opus", "medium");
    b.setTier("opus", "medium");
    const tb = await turn(b.hooks, b.$, "y1", "implement the parser");
    const ta = await turn(a.hooks, a.$, "y2", "implement the parser");
    assert.equal(tb.sent.model, "claude-opus-5-6");
    assert.equal(ta.sent.model, "claude-opus-5-6", "the older session is not ceded");
    assert.match(ta.text, /✳️/);
  });

  test("a resume whose cache has expired prices nothing as warm, snapshot or not", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-EXP" };
    const first = load(undefined, shared);
    await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
    first.setContext(20_000);
    first.setTier("fable", "xhigh");
    await turn(first.hooks, first.$, "x1", "plan it");
    await first.hooks.get("session.end")!(first.$, {}, async (e: unknown) => e);
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    const again = load(undefined, shared);
    await again.hooks.get("session.start")!(again.$, {}, async (e: unknown) => e);
    await again.hooks.get("classic.SessionStart")!(
      again.$,
      { source: "resume", model: "claude-fable-5-2", context_tokens: 20_000, prompt_cache_likely_expired: true },
      async (e: unknown) => e,
    );
    again.setContext(20_000);
    again.setTier("haiku", "low");
    const t = await turn(again.hooks, again.$, "x2", "2+2");
    assert.equal(t.sent.model, "claude-haiku-5-5", "no warm cache to protect");
    assert.doesNotMatch(t.text, /kept fable/);
  });

  test("a usage record missing its cache fields does not poison the numbers", async () => {
    const { hooks, $, setTier } = await boot();
    setTier("opus", "medium");
    await hooks.get("turn.start")!($, { text: "implement it", turnId: "nan1" }, async (e: unknown) => e);
    async function* thin(model: string) {
      yield { kind: "text", index: 0, text: "reply", ref: 1 };
      yield { kind: "stop", stopReason: "end_turn", usage: { model, input_tokens: 1000, output_tokens: 300 }, ref: 2 };
      return { stopReason: "end_turn" };
    }
    const out = (await collect(hooks.get("turn.step")!($, { turnId: "nan1", index: 0 }, (e: { model: string }) => thin(e.model))))
      .filter((c) => c.kind === "text")
      .map((c) => c.text)
      .join("");
    assert.doesNotMatch(out, /NaN/);
    assert.match(out, /\$0\.0\d+ · 1k in \(0% cached\)/);
    assert.doesNotMatch((await run(hooks, $, "")).text, /NaN/);
  });

  test("a step whose turn.start this copy never saw still counts what it cost", async () => {
    const { hooks, $ } = await boot();
    await collect(hooks.get("turn.step")!($, { turnId: "orphan", index: 0 }, () => answeredBy("claude-opus-5-6")));
    assert.match((await run(hooks, $, "")).text, /spent\s+\$0\.0\d+ this session/);
  });

  test("an unpriced step in a turn does not erase a priced step's dollars from the session total", async () => {
    // addUsage clears the row's own displayed cost to undefined the moment
    // any step of the turn can't be priced (a display choice: a partial
    // total must not read as the whole). A prior version diffed that field
    // before and after to find each step's cost for the session total, so
    // the moment it cleared, the diff went negative and subtracted a step
    // already billed.
    const { hooks, $, setTier } = await boot();
    setTier("opus", "medium");
    await hooks.get("turn.start")!($, { text: "implement it", turnId: "mix1" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "mix1", index: 0 }, () => answeredBy("claude-opus-5-6", "tool_use")));
    const afterPriced = Number((await run(hooks, $, "")).text.match(/spent\s+\$([\d.]+)/)?.[1]);
    assert.ok(afterPriced > 0, "the priced step is counted");
    await collect(hooks.get("turn.step")!($, { turnId: "mix1", index: 1 }, () => answeredBy("<synthetic>")));
    const afterUnpriced = Number((await run(hooks, $, "")).text.match(/spent\s+\$([\d.]+)/)?.[1]);
    assert.equal(afterUnpriced, afterPriced, "the unpriced step adds nothing, and takes nothing away");
  });

  test("a priced step after an unpriced one in the same turn is still counted", async () => {
    // The mirror case: when the *first* step of a turn is unpriced, the
    // row's displayed cost never gets set at all, so every later priced
    // step's diff-against-the-row was 0 - 0 — dropping the whole turn from
    // the session total, however many of its steps really did cost money.
    const { hooks, $, setTier } = await boot();
    setTier("opus", "medium");
    await hooks.get("turn.start")!($, { text: "implement it", turnId: "mix2" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "mix2", index: 0 }, () => answeredBy("<synthetic>", "tool_use")));
    await collect(hooks.get("turn.step")!($, { turnId: "mix2", index: 1 }, () => answeredBy("claude-opus-5-6")));
    assert.match((await run(hooks, $, "")).text, /spent\s+\$0\.0\d+ this session/, "the priced step is not lost");
  });

  test("only the opening of a long prompt is kept, so a session of pastes still saves", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-LONG" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    await turn(kit.hooks, kit.$, "long1", "x".repeat(200_000));
    assert.ok(JSON.stringify(shared.store.get("session:sess-LONG")).length < 20_000);
  });

  test("an agent that finishes before its reply's last response gets one summary, not two", async () => {
    // agent.list says completed at the stop, so the summary is written
    // there; the task's notification then wakes the loop once more.
    const { hooks, $, setTier, setAgentStatus } = await boot();
    setTier("fable", "xhigh");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "q1" }, async (e: unknown) => e);
    setAgentStatus("running");
    await hooks.get("agent.spawn")!($, { prompt: "review the cluster", description: "Review", agentId: "agent-1" }, async (e: { agentId?: string }) => ({ ...e, agentId: "agent-1" }));
    setAgentStatus("completed");
    const first = (await collect(hooks.get("turn.step")!($, { turnId: "q1", index: 0 }, (e: { model: string }) => answeredBy(e.model))))
      .filter((c) => c.kind === "text").map((c) => c.text).join("");
    const xml = '<task-notification><task-id>agent-1</task-id><summary>Agent "Review" completed</summary></task-notification>';
    const second = await turn(hooks, $, "q2", xml);
    const both = first + second.text;
    assert.equal(both.match(/% cached\)/g)?.length, 1, "one summary across the reply and its wake-up");
  });

  test("a wake-up for a task whose reply was given up gets a block of its own", async () => {
    const { hooks, $, setTier, setAgentStatus } = await boot();
    setTier("fable", "xhigh");
    await hooks.get("turn.start")!($, { text: "review everything", turnId: "g1" }, async (e: unknown) => e);
    setAgentStatus("running");
    await hooks.get("agent.spawn")!($, { prompt: "review the cluster", description: "Review", agentId: "agent-1" }, async (e: { agentId?: string }) => ({ ...e, agentId: "agent-1" }));
    await collect(hooks.get("turn.step")!($, { turnId: "g1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    // The person moves on while the agent runs; that reply is summarised.
    const typed = await turn(hooks, $, "g2", "unrelated quick question");
    assert.match(typed.text, /% cached\)/);
    setAgentStatus("completed");
    const xml = '<task-notification><task-id>agent-1</task-id><summary>Agent "Review" completed</summary></task-notification>';
    const woke = await turn(hooks, $, "g3", xml);
    assert.match(woke.text, /% cached\)/, "the agent's cost lands somewhere in the transcript");
  });

  test("routing off still sees responses rewrite an expired cache", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(20_000);
    setTier("fable", "xhigh");
    await turn(hooks, $, "eo1", "plan it");
    await hooks.get("classic.SessionStart")!($, { source: "resume", model: "claude-fable-5-2", context_tokens: 20_000, prompt_cache_likely_expired: true }, async (e: unknown) => e);
    await run(hooks, $, "off");
    await hooks.get("turn.start")!($, { text: "carry on", turnId: "eo2" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "eo2", index: 0 }, () => answeredBy("claude-fable-5-2")));
    await run(hooks, $, "on");
    setTier("haiku", "low");
    const t = await turn(hooks, $, "eo3", "2+2");
    assert.match(t.text, /kept fable: haiku costs/, "priced against the cache the off-turn wrote");
  });

  test("a prompt repeated by the same copy is routed each time", async () => {
    const kit = load(undefined, { store: new Map(), id: "sess-REP" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    for (const id of ["r1", "r2"]) {
      await kit.hooks.get("turn.start")!(kit.$, { text: "again", turnId: id }, async (e: unknown) => e);
      const out = (await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model))))
        .filter((c) => c.kind === "text")
        .map((c) => c.text)
        .join("");
      assert.match(out, /✳️ opus/, id);
    }
  });

  test("a session id that changes under a live copy is followed, not treated as a stranger", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-OLDID" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus", "medium");
    await turn(kit.hooks, kit.$, "i1", "implement it");
    shared.id = "sess-NEWID";
    await turn(kit.hooks, kit.$, "i2", "and the tests");
    assert.ok(shared.store.has("session:sess-NEWID"), "saves follow the new id");
    assert.ok(shared.store.has("owner:session:sess-NEWID"), "and the claim does too");
    const status = (await run(kit.hooks, kit.$, "")).text;
    assert.match(status, /and the tests/);
    assert.match(status, /implement it/, "the state came along");
  });

  test("the session ending releases its claim, so a later process on it is not left standing aside", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-END" };
    const env = {};
    const first = load(env, shared);
    await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const second = load(env, shared);
    await second.hooks.get("session.start")!(second.$, {}, async (e: unknown) => e);
    await second.hooks.get("session.end")!(second.$, {}, async (e: unknown) => e);
    assert.ok(!shared.store.has("owner:session:sess-END"));
    // Two processes share the store but not a runtime: clear the runtime's
    // marker so `first` stands for the other process it models.
    (globalThis as { __jevRouterNewest?: number }).__jevRouterNewest = 0;
    first.setTier("opus", "medium");
    assert.equal((await turn(first.hooks, first.$, "e1", "implement the parser")).sent.model, "claude-opus-5-6");
  });

  test("two copies of the module in one session: the newest routes and writes, the old stands aside", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-TWO" };
    const env = {};
    const old = load(env, shared);
    await old.hooks.get("session.start")!(old.$, {}, async (e: unknown) => e);
    old.setTier("opus", "medium");
    await turn(old.hooks, old.$, "d0", "implement it");
    await new Promise((r) => setTimeout(r, 5));
    // The plugin's files change: the engine loads a second copy and keeps the first.
    const fresh = load(env, shared);
    fresh.setTier("opus", "medium");

    // The engine runs both copies' hooks on each event, the older one outermost.
    const both = async (id: string, prompt: string) => {
      await old.hooks.get("turn.start")!(old.$, { text: prompt, turnId: id }, (e: unknown) =>
        fresh.hooks.get("turn.start")!(fresh.$, e, async (x: unknown) => x),
      );
      const chunks = await collect(
        old.hooks.get("turn.step")!(old.$, { turnId: id, index: 0 }, (e: { model: string }) =>
          fresh.hooks.get("turn.step")!(fresh.$, e, (x: { model: string }) => answeredBy(x.model)),
        ),
      );
      return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
    };

    const first = await both("d1", "and the tests");
    assert.equal(first.match(/✳️/g)?.length, 1, "one route line, not two");
    assert.equal(first.match(/% cached\)/g)?.length, 1, "one summary, not two");

    const asked = old.fetches();
    const second = await both("d2", "and the docs");
    assert.equal(old.fetches(), asked, "the old copy no longer asks the router");
    assert.equal(second.match(/✳️/g)?.length, 1);
    assert.equal(second.match(/% cached\)/g)?.length, 1);

    // A third copy loaded in the middle of a turn: still one summary for it.
    await old.hooks.get("turn.start")!(old.$, { text: "long task", turnId: "d9" }, (e: unknown) =>
      fresh.hooks.get("turn.start")!(fresh.$, e, async (x: unknown) => x),
    );
    await collect(
      old.hooks.get("turn.step")!(old.$, { turnId: "d9", index: 0 }, (e: { model: string }) =>
        fresh.hooks.get("turn.step")!(fresh.$, e, (x: { model: string }) => answeredBy(x.model, "tool_use")),
      ),
    );
    await new Promise((r) => setTimeout(r, 5));
    const third = load(env, shared);
    const end = await collect(
      old.hooks.get("turn.step")!(old.$, { turnId: "d9", index: 1 }, (e: { model: string }) =>
        fresh.hooks.get("turn.step")!(fresh.$, e, (x: { model: string }) =>
          third.hooks.get("turn.step")!(third.$, x, (y: { model: string }) => answeredBy(y.model)),
        ),
      ),
    );
    const endText = end.filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.equal(endText.match(/% cached\)/g)?.length, 1, "one summary when a copy arrives mid-turn");
  });

  test("the model a resume restores is not a move", async () => {
    const { hooks, $, setTier, setContext } = await boot();
    setContext(150_000);
    await hooks.get("classic.SessionStart")!(
      $,
      { source: "resume", model: "claude-fable-5-2", context_tokens: 150_000, prompt_cache_likely_expired: false },
      async (e: unknown) => e,
    );
    await hooks.get("classic.PostModelSwitch")!(
      $,
      { from_model: "claude-opus-5-6", to_model: "claude-fable-5-2", source: "resume" },
      async (e: unknown) => e,
    );
    setTier("haiku", "low");
    assert.equal((await turn(hooks, $, "r1", "2+2")).sent.model, "claude-fable-5-2");
  });

  test("a nudge that finishes a reply the person started closes it with the summary", async () => {
    const { hooks, $, setTier } = await boot();
    setTier("fable", "xhigh");
    await hooks.get("turn.start")!($, { text: "plan it", turnId: "n1" }, async (e: unknown) => e);
    await collect(hooks.get("turn.step")!($, { turnId: "n1", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const nudged = await turn(hooks, $, "n2", "The user hasn’t heard from you in a while — say what you’re doing, then continue.");
    assert.match(nudged.text, /2 turns: fable, fable \(1 nudged\)/);
    assert.doesNotMatch(nudged.text, /✳️/, "still no route line for the nudge");
  });

  test("a turn with no text is the engine continuing, not a prompt to grade", async () => {
    const { hooks, $, setTier, fetches } = await boot();
    setTier("fable", "xhigh");
    await turn(hooks, $, "e1");
    const asked = fetches();
    const t = await turn(hooks, $, "e2", "");
    assert.equal(fetches(), asked);
    assert.equal(t.sent.model, "claude-fable-5-2");
    assert.doesNotMatch(t.text, /empty prompt/);
  });

  test("the summary opens a block past a tool block, and a failed request gets none", async () => {
    const { hooks, $ } = await boot();
    await hooks.get("turn.start")!($, { text: "x", turnId: "i1" }, async (e: unknown) => e);
    async function* textThenTool() {
      yield { kind: "text", index: 0, text: "reply", ref: 1 };
      yield { kind: "tool", index: 1, ref: 2 };
      yield { kind: "stop", stopReason: "max_tokens", usage: usage("claude-opus-5-6"), ref: 3 };
      return { stopReason: "max_tokens" };
    }
    const chunks = await collect(hooks.get("turn.step")!($, { turnId: "i1", index: 0 }, () => textThenTool()));
    const summary = chunks.find((c) => c.kind === "text" && /% cached\)/.test(c.text ?? ""));
    assert.equal((summary as { index: number }).index, 2);

    await hooks.get("turn.start")!($, { text: "y", turnId: "i2" }, async (e: unknown) => e);
    async function* failed() {
      yield { kind: "stop", stopReason: null, usage: null, ref: 1 };
      return { stopReason: null };
    }
    const none = await collect(hooks.get("turn.step")!($, { turnId: "i2", index: 0 }, () => failed()));
    assert.doesNotMatch(text(none), /% cached\)/);
  });

});

describe("register: audit regressions (2026-09-28)", () => {
  test("a reply opening with its own ⚠️ warnings keeps them, and the rest of the turn stays routed", async () => {
    const { hooks, $ } = load();
    await hooks.get("turn.start")!($, { text: "force push it", turnId: "w1" }, async (e: unknown) => e);
    const models: string[] = [];
    const step = (index: number, ...texts: string[]) =>
      collect(
        hooks.get("turn.step")!($, { turnId: "w1", index, model: "claude-fable-5-2" }, (e: { model: string }) => {
          models.push(e.model);
          return modelSays(...texts);
        }),
      );
    const first = await step(0, "> ⚠️ This force-pushes.\n> ⚠️ It rewrites history.\n\nHere is the plan.");
    const text = first.filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.match(text, /^> ✳️ opus · /, "the route line is written");
    assert.match(text, /> ⚠️ This force-pushes\.\n> ⚠️ It rewrites history\.\n\nHere is the plan\.$/, "both warnings kept");
    await step(1, "more");
    assert.deepEqual(models, ["claude-opus-5-6", "claude-opus-5-6"], "the second step is still rewritten");
  });
});

describe("register: the environment still governs what no command set (2026-09-28)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const boot = async (env: Record<string, string>, shared: { store: Map<string, unknown>; id: string }) => {
    const kit = load({ ...env }, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  test("a reload with a changed JEV_ROUTER_* follows it, while a command's setting is kept", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-ENV" };
    const first = await boot({}, shared);
    await first.hooks.get("turn.start")!(first.$, { text: "x", turnId: "e1" }, async (e: unknown) => e);
    await collect(first.hooks.get("turn.step")!(first.$, { turnId: "e1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    await run(first.hooks, first.$, "ceiling medium");
    const again = await boot(
      { JEV_ROUTER_PRICE_CHECK: "0", JEV_ROUTER_CEILING: "low", JEV_ROUTER_EXCLUDE: "fable" },
      shared,
    );
    const status = (await run(again.hooks, again.$, "")).text;
    assert.match(status, /price\s+off/);
    assert.match(status, /off: fable/);
    assert.match(status, /ceiling\s+medium/, "the command's ceiling still wins");
  });
  test("/jev --on and /jev --quiet are the same commands", async () => {
    const { hooks, $ } = load();
    assert.match((await run(hooks, $, "--off")).text, /Routing off/);
    assert.match((await run(hooks, $, "--on")).text, /Routing on/);
    assert.doesNotMatch((await run(hooks, $, "--quiet")).text, /not a command/);
  });
});

describe("register: a switch no response confirmed (2026-09-28)", () => {
  test("a turn moved to a new tier and interrupted before any response leaves the old tier warm", async () => {
    const { hooks, $, setTier, setContext } = load();
    const turn = async (id: string, text: string, answer: (model: string) => AsyncIterable<unknown>) => {
      await hooks.get("turn.start")!($, { text, turnId: id }, async (e: unknown) => e);
      let sent = "";
      const chunks = await collect(
        hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string }) => ((sent = e.model), answer(e.model))),
      );
      return { sent, text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join("") };
    };
    setTier("opus");
    assert.equal((await turn("u1", "implement it", (m) => answeredBy(m))).sent, "claude-opus-5-6");
    setTier("fable", "xhigh");
    // Failed before the model said anything: nothing was written on fable.
    async function* failedEarly() {
      yield { kind: "engine", ref: 1 };
      yield { kind: "stop", stopReason: null, usage: null, ref: 2 };
      return { stopReason: null };
    }
    assert.equal((await turn("u2", "plan it", () => failedEarly())).sent, "claude-fable-5-2");
    setContext(150_000);
    setTier("haiku", "low");
    const t = await turn("u3", "what is 2+2", (m) => answeredBy(m));
    assert.match(t.text, /kept opus: haiku costs/, "priced against opus, which is what is warm");
  });

  test("a switch interrupted after the model began answering counts the new tier as warm", async () => {
    const { hooks, $, setTier, setContext } = load();
    const turn = async (id: string, text: string, answer: (model: string) => AsyncIterable<unknown>) => {
      await hooks.get("turn.start")!($, { text, turnId: id }, async (e: unknown) => e);
      const chunks = await collect(hooks.get("turn.step")!($, { turnId: id, index: 0 }, (e: { model: string }) => answer(e.model)));
      return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
    };
    setTier("opus");
    await turn("v1", "implement it", (m) => answeredBy(m));
    setTier("fable", "xhigh");
    // Esc after text began: no usage, but the request was read on fable.
    await turn("v2", "plan it", () => modelSays("Let me"));
    setContext(150_000);
    setTier("haiku", "low");
    assert.match(await turn("v3", "what is 2+2", (m) => answeredBy(m)), /kept fable: haiku costs/);
  });

  test("the switch still awaiting its first answer survives a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-UNC" };
    const first = load(undefined, shared);
    await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
    first.setTier("opus");
    await first.hooks.get("turn.start")!(first.$, { text: "implement it", turnId: "r1" }, async (e: unknown) => e);
    await collect(first.hooks.get("turn.step")!(first.$, { turnId: "r1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    first.setTier("fable", "xhigh");
    await first.hooks.get("turn.start")!(first.$, { text: "plan it", turnId: "r2" }, async (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const again = load(undefined, shared);
    again.setContext(150_000);
    again.setTier("haiku", "low");
    await again.hooks.get("turn.start")!(again.$, { text: "what is 2+2", turnId: "r3" }, async (e: unknown) => e);
    const chunks = await collect(again.hooks.get("turn.step")!(again.$, { turnId: "r3", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    assert.match(chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""), /kept opus: haiku costs/);
  });
});

describe("register: a resume into another session in the same process (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const turnOn = async (kit: ReturnType<typeof load>, id: string) => {
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: id }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model)));
  };
  test("does not carry the old session's /jev settings or its on/off over", async () => {
    const store = new Map<string, unknown>();
    // Session B exists with routing turned off and no other command.
    const b = load(undefined, { store, id: "sess-RB" });
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    await turnOn(b, "b1");
    await run(b.hooks, b.$, "off");
    await new Promise((r) => setTimeout(r, 5));
    // A later process works in session A, lowers the ceiling, then resumes B.
    const shared = { store, id: "sess-RA" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await run(a.hooks, a.$, "ceiling low");
    await turnOn(a, "a1");
    shared.id = "sess-RB";
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume" }, async (e: unknown) => e);
    const before = a.fetches();
    await a.hooks.get("turn.start")!(a.$, { text: "plan it", turnId: "a2" }, async (e: unknown) => e);
    assert.equal(a.fetches(), before, "B's own /jev off holds: the router is not asked");
    assert.match((await run(a.hooks, a.$, "")).text, /ceiling\s+xhigh/, "A's /jev ceiling low stayed in A");
  });
  test("releases the old session's claim, so another process can route it later", async () => {
    const store = new Map<string, unknown>();
    const shared = { store, id: "sess-OX" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await turnOn(a, "x1");
    assert.ok(store.has("owner:session:sess-OX"));
    shared.id = "sess-OY";
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume" }, async (e: unknown) => e);
    assert.equal(store.has("owner:session:sess-OX"), false);
  });
});

describe("register: store growth (2026-09-29)", () => {
  test("finished subagents are trimmed from the map, running ones kept", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-SPAWN" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const rows: { id: string; type: string; description: string; status: string }[] = [];
    kit.$.agent.list = async () => rows;
    for (let i = 0; i < 80; i++) {
      const id = `agent-${i}`;
      rows.push({ id, type: "Explore", description: "d", status: i === 3 ? "running" : "completed" });
      await kit.hooks.get("agent.spawn")!(
        kit.$,
        { prompt: "list files", description: "d", subagentType: "Explore", fork: false, background: true },
        async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: id }),
      );
    }
    const snap = shared.store.get("session:sess-SPAWN") as { spawned: [string, number][] };
    assert.ok(snap.spawned.length <= 33, `kept ${snap.spawned.length}`);
    assert.ok(snap.spawned.some(([id]) => id === "agent-3"), "the running one stays");
  });
  test("a day-old claim on a session that never saved is dropped", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-NEW" };
    shared.store.set("owner:session:sess-GONE", Date.now() - 2 * 24 * 60 * 60 * 1000);
    shared.store.set("owner:session:sess-RECENT", Date.now() - 60_000);
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "o1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "o1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    assert.equal(shared.store.has("owner:session:sess-GONE"), false);
    assert.equal(shared.store.has("owner:session:sess-RECENT"), true, "a recent one may be a live session");
    assert.equal(shared.store.has("owner:session:sess-NEW"), true);
  });
});

describe("register: what a task's notification sends to the router (2026-09-29)", () => {
  test("nothing: the turn goes on without a question", async () => {
    const { hooks, $, fetches } = load();
    const notice =
      '<task-notification><task-id>t9</task-id><summary>Agent "reader" completed</summary><result>API_TOKEN=sk-secret-123 found in .env</result></task-notification>';
    await hooks.get("turn.start")!($, { text: notice, turnId: "p1" }, async (e: unknown) => e);
    assert.equal(fetches(), 0);
  });
});

describe("register: round-3 audit (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const turnOn = async (kit: ReturnType<typeof load>, id: string, text = "x", answer = (m: string) => answeredBy(m)) => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answer(e.model)));
    return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
  };
  const started = async (env?: Record<string, string | undefined>, shared = { store: new Map<string, unknown>(), id: `sess-${Math.random()}` }) => {
    const kit = load(env, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return { ...kit, shared };
  };

  test("/model right after a resume into another session is not undone by that session's snapshot", async () => {
    const store = new Map<string, unknown>();
    const b = await started(undefined, { store, id: "sess-M2" });
    await turnOn(b, "m1");
    await new Promise((r) => setTimeout(r, 5));
    const shared = { store, id: "sess-M1" };
    const a = await started(undefined, shared);
    await turnOn(a, "m0");
    shared.id = "sess-M2";
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume" }, async (e: unknown) => e);
    await a.hooks.get("classic.PostModelSwitch")!(a.$, { from_model: "claude-opus-5-6", to_model: "claude-haiku-5-5", source: "user" }, async (e: unknown) => e);
    assert.match((await run(a.hooks, a.$, "")).text, /session\s+claude-haiku-5-5, nothing routed yet/);
  });

  test("what is spent with routing off survives a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-OFF" };
    const a = await started(undefined, shared);
    await turnOn(a, "o0");
    await run(a.hooks, a.$, "off");
    const spentOff = async (kit: ReturnType<typeof load>) => (await run(kit.hooks, kit.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];
    await turnOn(a, "o1");
    const before = await spentOff(a);
    await new Promise((r) => setTimeout(r, 5));
    const b = load(undefined, shared);
    assert.equal(await spentOff(b), before);
  });

  test("an expired cache on one resumed session does not carry into the next", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-EA" };
    const kit = await started(undefined, shared);
    await turnOn(kit, "e0");
    shared.id = "sess-EB";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", prompt_cache_likely_expired: true }, async (e: unknown) => e);
    shared.id = "sess-EC";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", context_tokens: 10_000, model: "claude-opus-5-6" }, async (e: unknown) => e);
    kit.setContext(10_000);
    kit.setTier("haiku", "low");
    await kit.hooks.get("turn.start")!(kit.$, { text: "2+2", turnId: "e1" }, async (e: unknown) => e);
    let sent = "";
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "e1", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-opus-5-6", "held on the warm cache, not priced as cold");
  });

  test("a spawn another hook denied is not recorded as an agent", async () => {
    const kit = await started();
    await kit.hooks.get("agent.spawn")!(
      kit.$,
      { prompt: "scan", description: "Scan repo", subagentType: "general-purpose", fork: false, background: false },
      async () => ({ model: "claude-opus-5-6", deny: "not allowed" }),
    );
    assert.doesNotMatch((await run(kit.hooks, kit.$, "")).text, /Scan repo/);
  });

  test("/jev -- off, and a tab between words, are read as typed", async () => {
    const kit = await started();
    assert.match((await run(kit.hooks, kit.$, "-- off")).text, /Routing off/);
    assert.match((await run(kit.hooks, kit.$, "price\toff")).text, /price checks off/);
    assert.match((await run(kit.hooks, kit.$, "ceiling\tlow")).text, /low for all/);
  });

  test("a reload mid-turn keeps the cost of steps not yet saved", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-MID" };
    const a = await started(undefined, shared);
    await turnOn(a, "p0");
    await a.hooks.get("turn.start")!(a.$, { text: "big job", turnId: "p1" }, async (e: unknown) => e);
    for (let i = 0; i < 3; i++)
      await collect(a.hooks.get("turn.step")!(a.$, { turnId: "p1", index: i }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const before = (await run(a.hooks, a.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    assert.equal((await run(b.hooks, b.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1], before);
  });

  test("a go-ahead after the engine's summary compaction continues the tier that proposed the work", async () => {
    const kit = await started();
    kit.setTier("fable", "xhigh");
    await turnOn(kit, "g1", "plan it");
    await kit.hooks.get("session.compact")!(kit.$, { trigger: "auto", messages: [] }, async () => ({ messages: [] }));
    let sent = "";
    await kit.hooks.get("turn.start")!(kit.$, { text: "yes", turnId: "g2" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "g2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-fable-5-2");
  });

  test("Fable's first-request effort is for the first request only, not every step of the first turn", async () => {
    const kit = load(undefined, { store: new Map(), id: "sess-FT" });
    kit.setContext(null);
    kit.setTier("fable", "medium");
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "f1" }, async (e: unknown) => e);
    const efforts: string[] = [];
    for (let i = 0; i < 3; i++)
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "f1", index: i }, (e: { model: string; effort: string }) => (efforts.push(e.effort), answeredBy(e.model, i < 2 ? "tool_use" : "end_turn"))));
    assert.equal(efforts[0], "high");
    assert.deepEqual(efforts.slice(1), ["medium", "medium"]);
  });

  test("a notification after a turn that ended with no summary closes that reply", async () => {
    const kit = await started();
    await kit.hooks.get("turn.start")!(kit.$, { text: "go", turnId: "n1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "n1", index: 0 }, () => modelSays("partial")));
    const woke = await turnOn(kit, "n2", "<task-notification><task-id>bash-1</task-id><summary>Background command finished</summary></task-notification>");
    assert.doesNotMatch(woke, /✳️/);
    assert.match(woke, /2 turns: opus, opus \(1 woken by tasks\)/);
  });

  test("past the limit, failed agents are dropped before completed ones, which a message could resume", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-TRIM" };
    const kit = await started(undefined, shared);
    const rows: { id: string; type: string; description: string; status: string }[] = [];
    kit.$.agent.list = async () => rows;
    for (let i = 0; i < 40; i++) {
      const id = `agent-${i}`;
      rows.push({ id, type: "Explore", description: "d", status: i < 10 ? "failed" : "completed" });
      await kit.hooks.get("agent.spawn")!(
        kit.$,
        { prompt: "list files", description: "d", subagentType: "Explore", fork: false, background: true },
        async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: id }),
      );
    }
    const snap = shared.store.get("session:sess-TRIM") as { spawned: [string, number][] };
    const kept = snap.spawned.map(([id]) => id);
    assert.ok(kept.every((id) => Number(id.split("-")[1]) >= 8), `kept ${kept.join(",")}`);
    assert.ok(kept.includes("agent-10"), "completed ones are kept while failed ones remain to drop");
  });

});

describe("register: round-3 audit, persistence (2026-09-29)", () => {
  test("an expired cache is still known after a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-EXP" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume", prompt_cache_likely_expired: true, context_tokens: 60_000, model: "claude-opus-5-6" }, async (e: unknown) => e);
    await a.hooks.get('command.run:{"command":"jev"}')!(a.$, { args: "quiet" });
    await new Promise((r) => setTimeout(r, 5));
    const b = load(undefined, shared);
    b.setContext(60_000);
    b.setTier("fable", "xhigh");
    await b.hooks.get("turn.start")!(b.$, { text: "plan it", turnId: "x1" }, async (e: unknown) => e);
    let sent = "";
    await collect(b.hooks.get("turn.step")!(b.$, { turnId: "x1", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-fable-5-2", "staying is a rewrite too, so the upgrade is not held over the limit");
  });
  test("a switch confirmed by the first streamed text is saved, even when quiet writes no line", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-QC" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get('command.run:{"command":"jev"}')!(a.$, { args: "quiet" });
    a.setTier("opus");
    await a.hooks.get("turn.start")!(a.$, { text: "implement", turnId: "q1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "q1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    a.setTier("fable", "xhigh");
    await a.hooks.get("turn.start")!(a.$, { text: "plan", turnId: "q2" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "q2", index: 0 }, () => modelSays("Let me")));
    const snap = shared.store.get("session:sess-QC") as { unconfirmed: unknown };
    assert.equal(snap.unconfirmed, null);
  });
});

describe("register: round-4 audit (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const turnOn = async (kit: ReturnType<typeof load>, id: string, text = "x") => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
  };
  const spend = async (kit: ReturnType<typeof load>) => (await run(kit.hooks, kit.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];

  test("a reload does not take the old copy's state over a newer snapshot another process saved", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-NEWER" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await turnOn(a, "h1");
    // What the first process's copy holds: its own last save.
    const stale = JSON.parse(JSON.stringify(shared.store.get("session:sess-NEWER"))) as { savedAt: number };
    await new Promise((r) => setTimeout(r, 1100));
    // Another process goes on in the session and saves.
    const other = load(undefined, shared);
    await other.hooks.get("session.start")!(other.$, {}, async (e: unknown) => e);
    for (const id of ["h2", "h3", "h4"]) await turnOn(other, id);
    const newer = await spend(other);
    await new Promise((r) => setTimeout(r, 5));
    // Back in the first process, the plugin reloads. The harness runs both
    // "processes" in one runtime, so the replaced copy's live state is set
    // to what the first process's copy would hold.
    (globalThis as { __jevRouterLive?: unknown }).__jevRouterLive = () => ({ key: "session:sess-NEWER", state: stale, savedAt: stale.savedAt });
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    assert.equal(await spend(b), newer);
  });

  test("a resume that says the cache expired is not overruled by the resumed session's snapshot", async () => {
    const store = new Map<string, unknown>();
    const s2 = load(undefined, { store, id: "sess-X2" });
    await s2.hooks.get("session.start")!(s2.$, {}, async (e: unknown) => e);
    await turnOn(s2, "z1");
    await new Promise((r) => setTimeout(r, 5));
    const shared = { store, id: "sess-X1" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await turnOn(kit, "z0");
    shared.id = "sess-X2";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", prompt_cache_likely_expired: true, context_tokens: 60_000, model: "claude-opus-5-6" }, async (e: unknown) => e);
    kit.setContext(60_000);
    kit.setTier("fable", "xhigh");
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "z2" }, async (e: unknown) => e);
    let sent = "";
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "z2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-fable-5-2");
  });

  test("an agent spawned in parallel, not listed yet, outlives completed ones past the limit", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-PAR" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const rows: { id: string; type: string; description: string; status: string }[] = [];
    kit.$.agent.list = async () => rows;
    const spawn = (id: string) =>
      kit.hooks.get("agent.spawn")!(kit.$, { prompt: "list", description: "d", subagentType: "Explore", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: id }));
    for (let i = 0; i < 31; i++) {
      rows.push({ id: `c${i}`, type: "Explore", description: "d", status: "completed" });
      await spawn(`c${i}`);
    }
    await spawn("X");
    rows.push({ id: "Y", type: "Explore", description: "d", status: "running" });
    await spawn("Y");
    const snap = shared.store.get("session:sess-PAR") as { spawned: [string, number][] };
    assert.ok(snap.spawned.some(([id]) => id === "X"), "X kept");
  });

  test("an agent the router left alone gets one row, not one per turn", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "p", description: "Named", subagentType: "Explore", fork: false, background: true, model: "haiku" }, async () => ({ model: "claude-haiku-5-5", agentId: "agent-1" }));
    for (const t of ["s1", "s2", "s3"])
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: t, index: 0, agentId: "agent-1" }, (e: { model: string }) => answeredBy(e.model ?? "claude-haiku-5-5")));
    const rows = (await run(kit.hooks, kit.$, "")).text.split("\n").filter((l) => /not routed/.test(l));
    assert.equal(rows.length, 1);
  });

  test("a reply of the engine's nudges alone stays bounded in the snapshot", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-NUDGE" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await turnOn(kit, "t0", "go");
    for (let i = 0; i < 150; i++) await kit.hooks.get("turn.start")!(kit.$, { text: "", turnId: `nu${i}` }, async (e: unknown) => e);
    const snap = shared.store.get("session:sess-NUDGE") as { reply: number[] };
    assert.ok(snap.reply.length <= 64, `reply ${snap.reply.length}`);
  });

  test("/jev quiet between turn.start and the first text drops that turn's line", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "qq" }, async (e: unknown) => e);
    await run(kit.hooks, kit.$, "quiet");
    const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "qq", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    assert.doesNotMatch(chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""), /^> ✳️/);
  });
});

describe("register: round-4 session driver findings (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const spend = async (kit: ReturnType<typeof load>) => (await run(kit.hooks, kit.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];
  test("two reloads in a row keep what neither copy saved", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-TWO" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get("turn.start")!(a.$, { text: "work", turnId: "w1" }, async (e: unknown) => e);
    for (let i = 0; i < 3; i++)
      await collect(a.hooks.get("turn.step")!(a.$, { turnId: "w1", index: i }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const before = await spend(a);
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    const c = load(undefined, shared);
    await c.hooks.get("session.start")!(c.$, {}, async (e: unknown) => e);
    assert.equal(await spend(c), before);
  });
  test("/clear then /resume into the old session restores it, not an empty one", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-CA" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "c1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "c1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    const before = await spend(kit);
    shared.id = "sess-CB";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "clear" }, async (e: unknown) => e);
    shared.id = "sess-CA";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume" }, async (e: unknown) => e);
    assert.equal(await spend(kit), before);
    assert.doesNotMatch((await run(kit.hooks, kit.$, "")).text, /No turns yet/);
  });
  test("a reload before a new session's first save keeps that session's state", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FS" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    // Nothing saved yet under this key; the copy holds the session and has spent.
    shared.store.clear();
    await a.hooks.get("turn.start")!(a.$, { text: "work", turnId: "f1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "f1", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "f1", index: 1 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const before = await spend(a);
    shared.store.delete("session:sess-FS");
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    assert.equal(await spend(b), before);
  });
});

describe("register: round-5 findings (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  test("a reply kept open by many nudges keeps the person's turn, and is still summarised", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const step = async (id: string, text: string, stop: string) => {
      await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
      const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model, stop)));
      return chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
    };
    await step("r0", "build it", "tool_use");
    for (let i = 0; i < 70; i++) await step(`rn${i}`, "", "tool_use");
    assert.match(await step("rend", "", "end_turn"), /% cached\)/);
  });
  test("forks do not grow the snapshot, nor evict a routed agent", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FORK" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("fable", "xhigh");
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "p", description: "d", subagentType: "Explore", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "routed-1" }));
    for (let i = 0; i < 60; i++)
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: `fk${i}`, index: 0, agentId: `fork-${i}` }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6")));
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "p", description: "d", subagentType: "Explore", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "routed-2" }));
    const snap = shared.store.get("session:sess-FORK") as { spawned: [string, number][] };
    assert.ok(snap.spawned.length <= 2, `spawned ${snap.spawned.length}`);
    let sent = "";
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "r1s", index: 0, agentId: "routed-1" }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-fable-5-2");
  });
  test("/clear with an unreadable agent list keeps a running agent's routing", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("fable", "xhigh");
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "p", description: "d", subagentType: "Explore", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "agent-1" }));
    kit.$.agent.list = async () => { throw new Error("unavailable"); };
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "clear" }, async (e: unknown) => e);
    let sent = "";
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "a1", index: 0, agentId: "agent-1" }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-fable-5-2");
  });
  test("a claim left by a copy that died long ago does not stop an older live copy", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-DEAD" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    // A newer process claimed this session and was killed 40 minutes ago.
    const dead = Date.now() - 40 * 60 * 1000;
    const newer = Date.now() + 1e9;
    shared.store.set("owner:session:sess-DEAD", newer);
    shared.store.set("seen:session:sess-DEAD", { birth: newer, at: dead });
    const before = kit.fetches();
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "d1" }, async (e: unknown) => e);
    assert.equal(kit.fetches(), before + 1, "the router was asked: this copy routes");
  });
});

describe("register: round-6 findings (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  test("a resume into another session reads that session's model, not the old one's", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-MA" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "m1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "m1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    shared.id = "sess-MB";
    kit.setSessionModel("claude-haiku-5-5");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume" }, async (e: unknown) => e);
    assert.match((await run(kit.hooks, kit.$, "")).text, /session\s+claude-haiku-5-5/);
  });
  test("an agent the router left alone keeps its one row across a reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-UR" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get("agent.spawn")!(a.$, { prompt: "p", description: "Named", subagentType: "Explore", fork: false, background: true, model: "haiku" }, async () => ({ model: "claude-haiku-5-5", agentId: "agent-1" }));
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "u1", index: 0, agentId: "agent-1" }, (e: { model: string }) => answeredBy(e.model ?? "claude-haiku-5-5")));
    await new Promise((r) => setTimeout(r, 5));
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    await collect(b.hooks.get("turn.step")!(b.$, { turnId: "u2", index: 0, agentId: "agent-1" }, (e: { model: string }) => answeredBy(e.model ?? "claude-haiku-5-5")));
    const rows = (await run(b.hooks, b.$, "")).text.split("\n").filter((l) => /not routed/.test(l));
    assert.equal(rows.length, 1);
  });
});

describe("register: owner records across versions (2026-09-29)", () => {
  test("a newer copy's bare-number claim, as an earlier version writes it, is honoured and never goes stale", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-OLDV" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    // An earlier-version process loaded later and claimed: a bare stamp, no seen record.
    shared.store.set("owner:session:sess-OLDV", Date.now() + 1e9);
    shared.store.delete("seen:session:sess-OLDV");
    const before = kit.fetches();
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "v1" }, async (e: unknown) => e);
    assert.equal(kit.fetches(), before, "this copy stands aside");
  });
  test("the owner record this version writes is still a bare number", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-NUM" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "n1" }, async (e: unknown) => e);
    assert.equal(typeof shared.store.get("owner:session:sess-NUM"), "number");
  });
});

describe("register: round-6 session driver findings (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  const text = (chunks: { kind: string; text?: string }[]) => chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
  test("every turn keeps its route line and summary, the 33rd and past it too", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    for (let i = 1; i <= 70; i++) {
      await kit.hooks.get("turn.start")!(kit.$, { text: `task ${i}`, turnId: `b${i}` }, async (e: unknown) => e);
      const out = text(await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: `b${i}`, index: 0 }, (e: { model: string }) => answeredBy(e.model))));
      assert.match(out, /^> ✳️ /, `turn ${i} line`);
      assert.match(out, /% cached\)/, `turn ${i} summary`);
    }
  });
  test("a tier turned off is not held to after a compaction in the middle of the turn that moved to it", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setSessionModel("claude-sonnet-5-6");
    kit.setContext(20_000);
    kit.setTier("fable", "xhigh");
    await kit.hooks.get("turn.start")!(kit.$, { text: "switch to fable", turnId: "x1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "x1", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    await kit.hooks.get("session.compact")!(kit.$, { trigger: "auto", messages: [] }, async () => ({ messages: [] }));
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "x1", index: 1 }, (e: { model: string }) => answeredBy(e.model)));
    await run(kit.hooks, kit.$, "tiers off fable");
    kit.setTier("opus");
    let sent = "";
    await kit.hooks.get("turn.start")!(kit.$, { text: "next", turnId: "x2" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "x2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.notEqual(sent, "claude-fable-5-2");
  });
  test("session.end saves what the throttled saves had not", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-END" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get("turn.start")!(a.$, { text: "w", turnId: "e1" }, async (e: unknown) => e);
    for (let i = 0; i < 3; i++) await collect(a.hooks.get("turn.step")!(a.$, { turnId: "e1", index: i }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    const before = (await run(a.hooks, a.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1];
    await a.hooks.get("session.end")!(a.$, {}, async (e: unknown) => e);
    (globalThis as { __jevRouterLive?: unknown }).__jevRouterLive = undefined;
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    assert.equal((await run(b.hooks, b.$, "")).text.match(/spent\s+(\$[\d.]+)/)?.[1], before);
  });
  test("a late wake-up for a summarised reply does not write the summary of the reply open now", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setAgentStatus("completed");
    await kit.hooks.get("turn.start")!(kit.$, { text: "t1", turnId: "l1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l1", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "p", description: "d", subagentType: "general-purpose", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model ?? "inherit", agentId: "agent-1" }));
    assert.match(text(await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l1", index: 1 }, (e: { model: string }) => answeredBy(e.model)))), /% cached\)/);
    await kit.hooks.get("turn.start")!(kit.$, { text: "t2", turnId: "l2" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l2", index: 0 }, (e: { model: string }) => answeredBy(e.model, "tool_use")));
    await kit.hooks.get("turn.start")!(kit.$, { text: '<task-notification><task-id>agent-1</task-id><summary>Agent "d" completed</summary></task-notification>', turnId: "l3" }, async (e: unknown) => e);
    const woke = text(await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l3", index: 0 }, (e: { model: string }) => answeredBy(e.model))));
    assert.doesNotMatch(woke, /% cached\)/);
  });
  test("a resume that reports another model than the snapshot's is not held to the snapshot's", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-RA" };
    const kit = load(undefined, shared);
    kit.setSessionModel("claude-haiku-5-5");
    kit.setContext(30_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const turn = async (id: string, text: string) => {
      await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
      let sent = "";
      const engine = await kit.$.session.model();
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
      return sent;
    };
    // A runs on haiku, one unrouted turn: haiku is warm.
    kit.fail();
    await turn("r1", "implement it");
    shared.id = "sess-RB";
    kit.setSessionModel("claude-opus-5-6");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5-6", context_tokens: 30_000 }, async (e: unknown) => e);
    // Back to A, the session now reported on opus.
    shared.id = "sess-RA";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5-6", context_tokens: 30_000 }, async (e: unknown) => e);
    await run(kit.hooks, kit.$, "tiers off haiku");
    kit.setTier("sonnet");
    assert.notEqual(await turn("r2", "implement the next part"), "claude-haiku-5-5");
  });

});

describe("register: round-7 findings (2026-09-29)", () => {
  const run = (hooks: Map<string, Function>, $: unknown, args: string) =>
    hooks.get('command.run:{"command":"jev"}')!($, { args });
  test("session.end on a copy a reload replaced does not write its stale state over the newer one's", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-SE" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    await a.hooks.get("turn.start")!(a.$, { text: "x", turnId: "s1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "s1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    const b = load(undefined, shared);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    await run(b.hooks, b.$, "off");
    await b.hooks.get("session.end")!(b.$, {}, async (e: unknown) => e);
    await a.hooks.get("session.end")!(a.$, {}, async (e: unknown) => e);
    assert.equal((shared.store.get("session:sess-SE") as { enabled: boolean }).enabled, false);
  });
  test("a resume's reported model is not undone by a cut-short switch the snapshot still holds", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-RU" };
    const kit = load(undefined, shared);
    kit.setSessionModel("claude-haiku-5-5");
    kit.setContext(30_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const turn = async (id: string, text: string, step = true) => {
      await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
      if (!step) return "";
      let sent = "";
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
      return sent;
    };
    kit.fail();
    await turn("u0", "implement it");
    kit.setTier("opus");
    await turn("u1", "design the system", false);
    shared.id = "sess-RU2";
    kit.setSessionModel("claude-sonnet-5-6");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-sonnet-5-6", context_tokens: 30_000 }, async (e: unknown) => e);
    shared.id = "sess-RU";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-sonnet-5-6", context_tokens: 30_000 }, async (e: unknown) => e);
    kit.setTier("haiku");
    assert.equal(await turn("u2", "implement the next part"), "claude-sonnet-5-6");
  });
  test("a seen: record whose owner record is gone is swept once old", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-SW" };
    shared.store.set("seen:session:GONE", { birth: 1, at: Date.now() - 3 * 24 * 3600 * 1000 });
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "w1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "w1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    assert.equal(shared.store.has("seen:session:GONE"), false);
  });
});

describe("register: round-7 full-read findings (2026-09-29)", () => {
  test("in a fresh process that restored first, a resume's reported model still applies", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FR" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    a.setTier("fable", "xhigh");
    await a.hooks.get("turn.start")!(a.$, { text: "plan", turnId: "f1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "f1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    await a.hooks.get("session.end")!(a.$, {}, async (e: unknown) => e);
    (globalThis as { __jevRouterLive?: unknown }).__jevRouterLive = undefined;
    const b = load(undefined, shared);
    b.setSessionModel("claude-sonnet-5-6");
    b.setContext(30_000);
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    await b.hooks.get("classic.SessionStart")!(b.$, { source: "resume", model: "claude-sonnet-5-6", context_tokens: 30_000 }, async (e: unknown) => e);
    b.setTier("haiku", "medium");
    let sent = "";
    await b.hooks.get("turn.start")!(b.$, { text: "next", turnId: "f2" }, async (e: unknown) => e);
    await collect(b.hooks.get("turn.step")!(b.$, { turnId: "f2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-sonnet-5-6");
  });
  test("the footer says a turn went unrouted instead of showing the route before it", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "g1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "g1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    // /model leaves nothing running to stay on, so a failed answer leaves it unrouted.
    await kit.hooks.get("classic.PostModelSwitch")!(kit.$, { from_model: "claude-opus-5-6", to_model: "claude-sonnet-5-6", source: "user" }, async (e: unknown) => e);
    kit.fail();
    await kit.hooks.get("turn.start")!(kit.$, { text: "y", turnId: "g2" }, async (e: unknown) => e);
    const out = await kit.hooks.get('ui.render:{"component":"SessionMode"}')!(kit.$, { props: { modes: [] } }, async (e: { props: { modes: string[] } }) => e);
    assert.deepEqual(out.props.modes.filter((m: string) => !m.startsWith("cache ")), ["jev: not routed"]);
  });
});

describe("register: the prompt cache countdown", () => {
  const footer = async (kit: ReturnType<typeof load>) =>
    (await kit.hooks.get('ui.render:{"component":"SessionMode"}')!(kit.$, { props: { modes: [] } }, async (e: { props: { modes: string[] } }) => e)).props.modes as string[];
  const turn = async (kit: ReturnType<typeof load>, id: string, model = "claude-opus-5-6") => {
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: id }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, () => answeredBy(model)));
  };
  const realNow = Date.now;

  test("counts down from the request in the footer, redrawn each second until it is cold", async () => {
    let now = 1_797_000_000_000;
    Date.now = () => now;
    try {
      const kit = load();
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      assert.ok(!(await footer(kit)).some((m) => m.startsWith("cache ")), "no label before any request");
      assert.equal(kit.tick(), 0, "no timer before any request");

      await turn(kit, "c1");
      assert.ok((await footer(kit)).includes("cache 60:00"));
      const drawn = kit.invalidations();
      now += 61_000;
      assert.equal(kit.tick(), 1);
      assert.ok(kit.invalidations() > drawn, "each tick redraws");
      assert.ok((await footer(kit)).includes("cache 58:59"));

      // A new request starts the time over, on one timer.
      await turn(kit, "c2");
      assert.ok((await footer(kit)).includes("cache 60:00"));
      assert.equal(kit.tick(), 1);

      // Past the hour: cold, and the timer stops after drawing it.
      now += 60 * 60_000;
      assert.ok((await footer(kit)).includes("cache cold"));
      assert.equal(kit.tick(), 1);
      assert.equal(kit.tick(), 0);

      // /jev names it too.
      const report = await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "" }, async (e: unknown) => e);
      assert.match(report.text, /prompt cache: opus-5-6 cold \(1h\)/);
    } finally {
      Date.now = realNow;
    }
  });

  test("JEV_ROUTER_CACHE_TIMER=0 shows and runs nothing", async () => {
    const kit = load({ JEV_ROUTER_CACHE_TIMER: "0" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await turn(kit, "d1");
    assert.ok(!(await footer(kit)).some((m) => m.startsWith("cache ")));
    assert.equal(kit.tick(), 0);
  });

  test("the countdown survives a reload of the module", async () => {
    let now = 1_797_000_000_000;
    Date.now = () => now;
    try {
      const shared = { store: new Map<string, unknown>(), id: "sess-cache" };
      const first = load(undefined, shared);
      await first.hooks.get("session.start")!(first.$, {}, async (e: unknown) => e);
      await turn(first, "r1");
      now += 10 * 60_000;
      const second = load(undefined, shared);
      await second.hooks.get("session.start")!(second.$, {}, async (e: unknown) => e);
      await second.hooks.get("turn.start")!(second.$, { text: "/jev", turnId: "r2" }, async (e: unknown) => e);
      assert.ok((await footer(second)).includes("cache 50:00"), String(await footer(second)));
    } finally {
      Date.now = realNow;
    }
  });

  test("nested cache_creation sets 5m TTL and reply summary includes cache expiry line", async () => {
    const start = new Date(2026, 11, 21, 15, 20, 0).getTime();
    let now = start;
    Date.now = () => now;
    try {
      const kit = load();
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      await kit.hooks.get("turn.start")!(kit.$, { text: "check cache", turnId: "s1" }, async (e: unknown) => e);
      const chunks = await collect(
        kit.hooks.get("turn.step")!(kit.$, { turnId: "s1", index: 0 }, async function* () {
          yield { kind: "text", index: 0, text: "Done." };
          yield {
            kind: "stop",
            stopReason: "end_turn",
            usage: {
              model: "claude-opus-5-6",
              input_tokens: 10,
              output_tokens: 50,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 200,
              cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 0 },
            },
          };
        }),
      );
      const summary = chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
      assert.match(summary, /cache: opus-5-6 5:00 left \(5m, until 15:25\)/);
      const report = await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "" }, async (e: unknown) => e);
      assert.match(report.text, /prompt cache: opus-5-6 5:00 left \(5m\)/);
    } finally {
      Date.now = realNow;
    }
  });

  test("AbovePrompt renders on desktop and skips on terminal or survey", async () => {
    let now = 1_797_000_000_000;
    Date.now = () => now;
    try {
      const kit = load();
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      await turn(kit, "ap1");
      const $ui = {
        ...kit.$,
        ui: { ...kit.$.ui, resolve: () => ({ Text: (props: unknown) => ({ component: "Text", props }) }) },
      };
      const pass = async (e: unknown) => ({ passed: e });
      const desktop = await kit.hooks.get('ui.render:{"component":"AbovePrompt"}')!($ui, { surface: "desktop", props: {} }, pass);
      assert.deepEqual(desktop, { component: "Text", props: { dimColor: true, children: ["cache 60:00 · opus-5-6"] } });
      const terminal = await kit.hooks.get('ui.render:{"component":"AbovePrompt"}')!($ui, { surface: "terminal", props: {} }, pass);
      assert.ok("passed" in terminal);
      const survey = await kit.hooks.get('ui.render:{"component":"AbovePrompt"}')!($ui, { surface: "desktop", props: { hasSurvey: true } }, pass);
      assert.ok("passed" in survey);
    } finally {
      Date.now = realNow;
    }
  });

  test("JEV_ROUTER_CACHE_TIMER=0 omits the cache line from the reply summary", async () => {
    const kit = load({ JEV_ROUTER_CACHE_TIMER: "0" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("turn.start")!(kit.$, { text: "quiet cache", turnId: "q1" }, async (e: unknown) => e);
    const chunks = await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: "q1", index: 0 }, () => answeredBy("claude-opus-5-6")),
    );
    const summary = chunks.filter((c) => c.kind === "text").map((c) => c.text).join("");
    assert.doesNotMatch(summary, /cache:/);
  });
});

describe("register: two processes loaded in the same millisecond (2026-09-29)", () => {
  test("only one of them routes the session", async () => {
    const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
    const realNow = Date.now;
    const realRandom = Math.random;
    const T = realNow();
    const store = new Map<string, unknown>();
    // Each "process" has its own globals; both load at T with a fraction that ties.
    const loadAt = () => {
      g.__jevRouterNewest = 0;
      g.__jevRouterLive = undefined;
      let calls = 0;
      Date.now = () => T;
      Math.random = () => (calls++ === 0 ? 0.3 : realRandom());
      try {
        return load(undefined, { store, id: "sess-TIE" });
      } finally {
        Date.now = realNow;
        Math.random = realRandom;
      }
    };
    try {
      const a = loadAt();
      await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
      const b = loadAt();
      await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
      const routes = async (kit: ReturnType<typeof load>, id: string) => {
        await kit.hooks.get("turn.start")!(kit.$, { text: `work ${id}`, turnId: id }, async (e: unknown) => e);
        const chunks = await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => answeredBy(e.model)));
        return /^> ✳️/.test(chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""));
      };
      const both = [await routes(a, "ta"), await routes(b, "tb")];
      assert.equal(both.filter(Boolean).length, 1, `routed: ${both}`);
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
  });
});

describe("register: round-8 findings (2026-09-29)", () => {
  test("a fork's later turns keep it out of the routed agents", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-FK2" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    for (let i = 0; i < 40; i++)
      for (const t of ["a", "b"])
        await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: `f${i}${t}`, index: 0, agentId: `fork-${i}` }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6")));
    await kit.hooks.get("turn.start")!(kit.$, { text: "x", turnId: "m" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "m", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    const snap = shared.store.get("session:sess-FK2") as { spawned: unknown[]; unrouted: unknown[] };
    assert.equal(snap.spawned.length, 0);
    assert.ok(snap.unrouted.length <= 32);
  });
  test("a same-session resume reporting a dated id of the running model keeps the routed tier", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-DT" };
    const a = load(undefined, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    a.setTier("opus", "xhigh");
    await a.hooks.get("turn.start")!(a.$, { text: "x", turnId: "d1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "d1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume", model: "claude-opus-5-6-20260901", context_tokens: 30_000 }, async (e: unknown) => e);
    a.setContext(30_000);
    a.setTier("opus", "xhigh");
    let sent = "";
    await a.hooks.get("turn.start")!(a.$, { text: "y", turnId: "d2" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "d2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    assert.equal(sent, "claude-opus-5-6");
  });
});

describe("register: a restored session model is checked against the engine's (2026-09-29)", () => {
  test("a resume without a model does not hold to the placeholder of the session's old model", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-LA" };
    const kit = load({ JEV_ROUTER_EXCLUDE: "opus" }, shared);
    const start = kit.hooks.get("classic.SessionStart")!;
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setSessionModel("claude-opus-5");
    kit.setContext(100_000);
    await start(kit.$, { source: "resume", model: "claude-opus-5", context_tokens: 100_000 }, async (e: unknown) => e);
    kit.fail();
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement cursor pagination", turnId: "l1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5")));
    shared.id = "sess-LB";
    kit.setContext(null);
    await start(kit.$, { source: "clear" }, async (e: unknown) => e);
    shared.id = "sess-LA";
    kit.setSessionModel("claude-opus-5-6");
    kit.setContext(100_000);
    await start(kit.$, { source: "resume", context_tokens: 100_000 }, async (e: unknown) => e);
    kit.setTier("haiku");
    let sent = "";
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement cursor pagination", turnId: "l2" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "l2", index: 0 }, (e: { model: string }) => ((sent = e.model ?? "claude-opus-5-6"), answeredBy(sent))));
    assert.notEqual(sent, "claude-opus-5");
  });
  test("a second process on another model does not send the first one's placeholder", async () => {
    const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
    const shared = { store: new Map<string, unknown>(), id: "sess-LP" };
    const env = { JEV_ROUTER_EXCLUDE: "fable" };
    const a = load(env, shared);
    await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
    a.setSessionModel("claude-fable-5-2");
    a.setContext(100_000);
    await a.hooks.get("classic.SessionStart")!(a.$, { source: "resume", model: "claude-fable-5-2", context_tokens: 100_000 }, async (e: unknown) => e);
    a.fail();
    await a.hooks.get("turn.start")!(a.$, { text: "implement cursor pagination", turnId: "p1" }, async (e: unknown) => e);
    await collect(a.hooks.get("turn.step")!(a.$, { turnId: "p1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-fable-5-2")));
    g.__jevRouterNewest = undefined;
    g.__jevRouterLive = undefined;
    await new Promise((r) => setTimeout(r, 5));
    const b = load(env, shared);
    b.setSessionModel("claude-sonnet-5-6");
    b.setContext(100_000);
    b.setTier("haiku");
    await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
    let sent = "";
    await b.hooks.get("turn.start")!(b.$, { text: "implement cursor pagination for reports", turnId: "p2" }, async (e: unknown) => e);
    await collect(b.hooks.get("turn.step")!(b.$, { turnId: "p2", index: 0 }, (e: { model: string }) => ((sent = e.model ?? "claude-sonnet-5-6"), answeredBy(sent))));
    assert.notEqual(sent, "claude-fable-5-2");
  });
});

describe("register: text typed ahead of a notification (2026-09-29)", () => {
  test("is sent to the router without the notification's result", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const text =
      "please look\n<task-notification><task-id>t9</task-id><summary>Agent \"reader\" completed</summary><result>API_TOKEN=sk-secret-123</result></task-notification>";
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: "n1" }, async (e: unknown) => e);
    const state = kit.lastState() ?? "";
    assert.ok(state.includes("please look"), state);
    assert.ok(!state.includes("sk-secret"), state);
  });
});

describe("register: the copy that lost a same-stamp tie does not release the winner's claim (2026-09-29)", () => {
  test("session.end on the loser leaves the holder's owner and seen records", async () => {
    const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
    const realNow = Date.now;
    const realRandom = Math.random;
    const T = realNow();
    const store = new Map<string, unknown>();
    const loadAt = () => {
      g.__jevRouterNewest = 0;
      g.__jevRouterLive = undefined;
      let calls = 0;
      Date.now = () => T;
      Math.random = () => (calls++ === 0 ? 0.3 : realRandom());
      try {
        return load(undefined, { store, id: "sess-TIE2" });
      } finally {
        Date.now = realNow;
        Math.random = realRandom;
      }
    };
    try {
      const a = loadAt();
      await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
      const b = loadAt();
      await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
      // A claimed first; B found A's id in the seen record and stood aside.
      const seenBefore = JSON.stringify(store.get("seen:session:sess-TIE2"));
      await b.hooks.get("session.end")!(b.$, {}, async (e: unknown) => e);
      assert.ok(store.has("owner:session:sess-TIE2"), "the holder's owner record stays");
      assert.equal(JSON.stringify(store.get("seen:session:sess-TIE2")), seenBefore);
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
  });
});

describe("register: round-9 findings (2026-09-29)", () => {
  test("session B's first turn does not depend on whether session A had a snapshot", async () => {
    const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
    const run = async (withSnapshotA: boolean) => {
      g.__jevRouterNewest = undefined;
      g.__jevRouterLive = undefined;
      const shared = { store: new Map<string, unknown>(), id: "sess-SA" };
      const env = {};
      if (withSnapshotA) {
        const p1 = load(env, shared);
        await p1.hooks.get("session.start")!(p1.$, {}, async (e: unknown) => e);
        await p1.hooks.get("turn.start")!(p1.$, { text: "x", turnId: "a1" }, async (e: unknown) => e);
        await collect(p1.hooks.get("turn.step")!(p1.$, { turnId: "a1", index: 0 }, (e: { model: string }) => answeredBy(e.model)));
        await p1.hooks.get("session.end")!(p1.$, {}, async (e: unknown) => e);
        g.__jevRouterNewest = undefined;
        g.__jevRouterLive = undefined;
        await new Promise((r) => setTimeout(r, 5));
      }
      const kit = load(env, shared);
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      shared.id = "sess-SB";
      kit.setSessionModel("claude-sonnet-5-6");
      kit.setContext(100_000);
      await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5-6", context_tokens: 100_000 }, async (e: unknown) => e);
      kit.setTier("haiku");
      let sent = "";
      await kit.hooks.get("turn.start")!(kit.$, { text: "rename this variable", turnId: "b1" }, async (e: unknown) => e);
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "b1", index: 0 }, (e: { model: string }) => ((sent = e.model ?? "(session)"), answeredBy(sent))));
      return sent;
    };
    assert.equal(await run(true), await run(false));
  });

  test("a typed prompt that mentions the notification tag is sent to the router whole", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const text = "Refactor the parser so each <task-notification> block is read with a real XML parser, then add tests";
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: "tg1" }, async (e: unknown) => e);
    assert.equal(kit.lastState(), text);
  });

  test("malformed events pass through without throwing", async () => {
    const kit = load();
    const pass = async (e: unknown) => e;
    await kit.hooks.get("session.start")!(kit.$, {}, pass);
    await kit.hooks.get("turn.start")!(kit.$, { text: 42, turnId: "m1" }, pass);
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: null, description: "d" }, async () => ({ agentId: "ag-m" }));
    const out = await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, {}, pass);
    assert.equal(typeof (out as { text?: unknown }).text, "string");
    await kit.hooks.get('ui.render:{"component":"SessionMode"}')!(kit.$, { props: {} }, pass);
    let fellThrough = false;
    await kit.hooks.get("session.compact")!(kit.$, { trigger: "auto", messages: [null] }, async () => ((fellThrough = true), { messages: [] }));
    assert.ok(fellThrough, "a transcript with a hole is the engine's to compact");
  });

  test("an error with a carriage return does not break the route line", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.$.http.fetch = async () => {
      throw new Error("jev: $.http.fetch(x) failed: boom\r```\r# INJECTED");
    };
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement it", turnId: "cr1" }, async (e: unknown) => e);
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: "cr1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6")),
    )) as { kind: string; text?: string }[];
    const t = { text: chunks.filter((c) => c.kind === "text").map((c) => c.text).join("") };
    const first = t.text.split("\n")[0]!;
    assert.match(first, /^> ⚠️ not routed: request failed: boom # INJECTED/);
    assert.doesNotMatch(t.text, /\r/);
  });
});

describe("register: round-10 findings (2026-09-29)", () => {
  const jev = (kit: ReturnType<typeof load>, args: string) =>
    kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args }, async (e: unknown) => e) as Promise<{ text: string }>;

  for (const [name, notice] of [
    ["typed text on the same line", 'please look <task-notification><task-id>t9</task-id><summary>Agent "reader" completed</summary><result>API_TOKEN=sk-secret-123</result></task-notification>'],
    ["typed text on a line of its own", 'please look\n<task-notification id="1"><task-id>t9</task-id><summary>Agent "reader" completed</summary><result>API_TOKEN=sk-secret-123</result></task-notification>'],
  ] as const)
    test(`a notification's result stays out of the router's state: ${name}`, async () => {
      const kit = load();
      await kit.hooks.get("turn.start")!(kit.$, { text: notice, turnId: "p1" }, async (e: unknown) => e);
      assert.doesNotMatch(kit.lastState() ?? "", /sk-secret/);
      assert.match(kit.lastState() ?? "", /reader/);
    });

  test("/jev off then on right after a restore still checks the live model", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-RA10" };
    const kit = load(undefined, shared);
    kit.setSessionModel("claude-haiku-5-5");
    kit.setContext(30_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const step = async (id: string, text: string) => {
      await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
      let sent = "";
      const engine = await kit.$.session.model();
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
      return sent;
    };
    kit.fail();
    await step("r1", "implement it");
    shared.id = "sess-RB10";
    kit.setSessionModel("claude-opus-5-6");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", context_tokens: 30_000 }, async (e: unknown) => e);
    shared.id = "sess-RA10";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", context_tokens: 30_000 }, async (e: unknown) => e);
    await jev(kit, "off");
    await jev(kit, "on");
    kit.setTier("sonnet");
    assert.notEqual(await step("r2", "implement the next part"), "claude-haiku-5-5");
  });

  test("a ceiling lowered while an agent runs binds its later requests", async () => {
    const kit = load();
    kit.setTier("fable", "xhigh");
    await kit.hooks.get("agent.spawn")!(kit.$, { tool_use_id: "tu1", prompt: "audit the code base carefully", description: "Audit", subagentType: "general-purpose", parentModel: "claude-opus-5-6", fork: false, background: true }, async (e: { model?: string }) => ({ model: e.model, agentId: "agent-c1" }));
    const step = async (turnId: string) => {
      let sent: { effort?: string } = {};
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId, index: 0, agentId: "agent-c1", model: "claude-fable-5-2", effort: "high" }, (e: { model: string; effort?: string }) => ((sent = e), answeredBy(e.model))));
      return sent.effort;
    };
    assert.equal(await step("s1"), "xhigh");
    await jev(kit, "ceiling medium");
    assert.equal(await step("s2"), "medium");
  });

  test("/jev off <tier> and /jev none do not lift the ceiling", async () => {
    const kit = load({ JEV_ROUTER_CEILING: "fable:medium" });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    for (const args of ["off fable", "none"]) {
      const out = await jev(kit, args);
      assert.match(out.text, /is not a command/, args);
    }
    assert.match((await jev(kit, "")).text, /fable: medium|fable medium|medium/);
    assert.match((await jev(kit, "ceiling off")).text, /max/, "the ceiling command still opens it");
  });

});

describe("register: round-10 driver findings (2026-09-29)", () => {
  const stepOf = async (kit: ReturnType<typeof load>, id: string, text: string, engine: string, reply: string | string[] = "ok") => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    let sent = "";
    let out = "";
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine }, (e: { model: string }) => {
        sent = e.model;
        return (async function* () {
          for (const piece of typeof reply === "string" ? [reply] : reply) yield { kind: "text", index: 0, text: piece, ref: 1 };
          yield { kind: "stop", stopReason: "end_turn", usage: { model: e.model, input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 } };
        })();
      }),
    )) as { kind: string; text?: string }[];
    for (const c of chunks) if (c.kind === "text") out += c.text;
    return { sent, out };
  };

  test("a resume naming no model does not carry an earlier resume's model into another session", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-CB" };
    const kit = load({ JEV_ROUTER_EXCLUDE: "fable" }, shared);
    const start = kit.hooks.get("classic.SessionStart")!;
    kit.setSessionModel("claude-haiku-5-5");
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setContext(20_000);
    kit.setTier("sonnet", "medium");
    await stepOf(kit, "b0", "plan the billing architecture", "claude-haiku-5-5");
    shared.id = "sess-CA";
    kit.setSessionModel("claude-fable-5-2");
    await start(kit.$, { source: "resume", model: "claude-fable-5-2", context_tokens: 108_946 }, async (e: unknown) => e);
    shared.id = "sess-CB";
    kit.setSessionModel("claude-opus-5");
    kit.setContext(143_772);
    await start(kit.$, { source: "resume", context_tokens: 143_772 }, async (e: unknown) => e);
    kit.setTier("sonnet", "medium");
    const { sent } = await stepOf(kit, "b1", "implement cursor pagination", "claude-opus-5");
    assert.notEqual(sent, "claude-fable-5-2");
  });

  test("a reply whose first line is a long route-line look-alike still gets the route line and keeps routing", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("haiku", "medium");
    const first = await stepOf(kit, "lo1", "rename foo to bar", "claude-opus-5-6", [`> ⚠️ not routed: ${"word ".repeat(250)}`, "more words", "\nand more"]);
    assert.equal(first.sent, "claude-haiku-5-5");
    assert.match(first.out, /^> ✳️ haiku · /);
    const status = (await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "" }, async () => ({ text: "passed through" }))) as { text: string };
    assert.match(status.text, /routing\s+on/, "the copy still answers /jev");
  });

  test("prose that opens with the notification tag is a typed prompt", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const text = "<task-notification> blocks keep appearing in my logs; what writes them? Plan a fix across the hooks.";
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: "pt1" }, async (e: unknown) => e);
    assert.equal(kit.lastState(), text);
  });

  test("a fetch that rejects with no Error says so in words", async () => {
    for (const thrown of [undefined, { code: 1 }]) {
      const kit = load();
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.$.http.fetch = async () => {
        throw thrown;
      };
      const { out } = await stepOf(kit, "rj1", "implement it", "claude-opus-5-6");
      assert.doesNotMatch(out, /undefined|\[object Object\]/);
      assert.match(out, /request failed: unknown error/);
    }
  });

});

describe("register: off-contract spawn fields and chunks (2026-09-29)", () => {
  test("a spawn with no description, and chunks that are not text, pass through", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "x", description: null, subagentType: {} }, async () => ({ agentId: "ag-n" }));
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement it", turnId: "nc1" }, async (e: unknown) => e);
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: "nc1", index: 0 }, () =>
        (async function* () {
          yield null;
          yield { kind: "text", index: 0, text: undefined, ref: 1 };
          yield { kind: "text", index: 0, text: "ok", ref: 2 };
          yield { kind: "stop", stopReason: "end_turn", usage: { model: "claude-opus-5-6", input_tokens: 1 } };
        })(),
      ),
    )) as ({ kind: string; text?: unknown } | null)[];
    const text = chunks.filter((c) => c !== null && c.kind === "text" && typeof c.text === "string").map((c) => c!.text).join("");
    assert.doesNotMatch(text, /undefined/);
    assert.match(text, /ok/);
  });
});

describe("register: a subagent's prompt is cut at a notification (2026-09-29)", () => {
  test("a result pasted into a task does not reach the router", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    const prompt = "Continue from this:\n<task-notification>\n<task-id>a</task-id>\n<summary>done</summary>\n<result>AWS_SECRET=abc</result>\n</task-notification>\nand follow up";
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt, description: "follow up", subagentType: "general-purpose" }, async () => ({ agentId: "ag-p" }));
    assert.doesNotMatch(kit.lastState() ?? "", /AWS_SECRET/);
    assert.match(kit.lastState() ?? "", /Continue from this/);
  });
});

describe("register: round-13 driver findings (2026-09-29)", () => {
  const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
  const turnOn = async (kit: ReturnType<typeof load>, id: string, text: string, engine: string, pieces: string[] = ["ok"], stop = true) => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    let sent = "";
    let out = "";
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine, effort: "medium" }, (e: { model: string }) => {
        sent = e.model;
        return (async function* () {
          let ref = 1;
          for (const p of pieces) yield { kind: "text", index: 0, text: p, ref: ref++ };
          if (stop)
            yield { kind: "stop", stopReason: "end_turn", usage: { model: e.model, input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 } };
        })();
      }),
    )) as { kind: string; text?: string }[];
    for (const c of chunks) if (c.kind === "text") out += c.text;
    return { sent, out };
  };

  for (const direct of [true, false])
    test(`a resume naming no model does not send a turned-off tier the session left${direct ? "" : " (via another session)"}`, async () => {
      const shared = { store: new Map<string, unknown>(), id: "sess-R0" };
      const kit = load({ JEV_ROUTER_EXCLUDE: "opus" }, shared);
      const start = kit.hooks.get("classic.SessionStart")!;
      kit.setSessionModel("claude-fable-5-2");
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      shared.id = "sess-RA";
      kit.setSessionModel("claude-opus-5-6[1m]");
      kit.setContext(305_425);
      await start(kit.$, { source: "fork", context_tokens: 305_425 }, async (e: unknown) => e);
      await turnOn(kit, "a1", "yes", "claude-opus-5-6[1m]");
      if (!direct) {
        shared.id = "sess-RB";
        kit.setSessionModel("claude-sonnet-5-6");
        kit.setContext(21_694);
        await start(kit.$, { source: "resume", context_tokens: 21_694 }, async (e: unknown) => e);
        kit.setTier("sonnet", "medium");
        await turnOn(kit, "b1", "help me plan the architecture for multi-tenant billing", "claude-sonnet-5-6");
      }
      shared.id = "sess-RA";
      kit.setSessionModel("claude-fable-5-2");
      kit.setContext(null);
      await start(kit.$, { source: "resume", context_tokens: 0 }, async (e: unknown) => e);
      kit.setTier("sonnet");
      const { sent } = await turnOn(kit, "a2", "refactor the reports module", "claude-fable-5-2");
      assert.ok(!sent.startsWith("claude-opus"), sent);
    });

  test("a reload after a resume that named the model sends that model, not the snapshot's", async () => {
    const env = { JEV_ROUTER_EXCLUDE: "haiku,sonnet,opus" };
    const shared = { store: new Map<string, unknown>(), id: "sess-L0" };
    let kit = load(env, shared);
    kit.setSessionModel("claude-opus-5-6");
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    shared.id = "sess-LA";
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5-6" }, async (e: unknown) => e);
    await turnOn(kit, "a1", "yes", "claude-opus-5-6");
    shared.id = "sess-LB";
    kit.setSessionModel("claude-sonnet-5-6");
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-sonnet-5-6" }, async (e: unknown) => e);
    shared.id = "sess-LA";
    kit.setSessionModel("claude-opus-5");
    kit.setContext(394_418);
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "claude-opus-5", context_tokens: 394_418 }, async (e: unknown) => e);
    g.__jevRouterNewest = undefined;
    g.__jevRouterLive = undefined;
    await new Promise((r) => setTimeout(r, 5));
    kit = load(env, shared);
    kit.setSessionModel("claude-opus-5");
    kit.setContext(394_418);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("fable", "xhigh");
    const { sent } = await turnOn(kit, "a2", "use haiku", "claude-opus-5");
    assert.notEqual(sent, "claude-opus-5-6");
  });

  test("an answering model id a snapshot could not hold is not adopted", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-OD" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus");
    await kit.hooks.get("turn.start")!(kit.$, { text: "plan it", turnId: "o1" }, async (e: unknown) => e);
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "o1", index: 0 }, () =>
      (async function* () {
        yield { kind: "text", index: 0, text: "ok", ref: 1 };
        yield { kind: "stop", stopReason: "end_turn", usage: { model: "claude-opus-5-6\u0001x", input_tokens: 10 } };
      })(),
    ));
    kit.setTier("haiku");
    await turnOn(kit, "o2", "now rename foo", "claude-opus-5-6");
    const { unpack } = await import("../hooks/persist.ts");
    assert.notEqual(unpack(shared.store.get("session:sess-OD")), null);
  });

  test("a stream cut short while a look-alike opener is held still opens with the real line", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("sonnet");
    const { out } = await turnOn(kit, "ls1", "rename foo to bar", "claude-opus-5-6", ["> ✳️ fable · xhigh · kept fable: sonnet costs $2.03 vs $0.11 · 0ms", "word ", " more"], false);
    assert.match(out, /^> ✳️ sonnet · /);
  });

  test("usage read ahead is counted when the engine stops reading first", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-BR" };
    const kit = load(undefined, shared);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("haiku");
    await kit.hooks.get("turn.start")!(kit.$, { text: "rename foo to bar", turnId: "br1" }, async (e: unknown) => e);
    const it = kit.hooks.get("turn.step")!(kit.$, { turnId: "br1", index: 0 }, (e: { model: string }) =>
      (async function* () {
        yield { kind: "text", index: 0, text: "> ✳️ haiku · medium · the router 55% · 3ms", ref: 1 };
        yield { kind: "text", index: 0, text: "word word", ref: 2 };
        yield { kind: "stop", stopReason: "end_turn", usage: { model: e.model, input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0 } };
      })(),
    ) as AsyncIterable<{ kind: string }>;
    for await (const c of it) if (c.kind === "text") break;
    const snap = shared.store.get("session:sess-BR") as { spent: number };
    assert.ok(snap.spent > 0, String(snap.spent));
  });

  test("a rejection with a number or blank text reads as unknown error", async () => {
    for (const thrown of [Number.NaN, Number.POSITIVE_INFINITY, 0, "   "]) {
      const kit = load();
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.$.http.fetch = async () => {
        throw thrown;
      };
      const { out } = await turnOn(kit, "nn1", "implement it", "claude-opus-5-6");
      assert.match(out, /request failed: unknown error/, String(thrown));
    }
  });
});

describe("register: the live-model check reads only a model it can name (2026-09-29)", () => {
  for (const live of ["default", "opus", "opusplan"])
    test(`a warm placeholder holds when the engine reports ${live}`, async () => {
      const shared = { store: new Map<string, unknown>(), id: "sess-LV" };
      const kit = load(undefined, shared);
      kit.setSessionModel("claude-opus-5-6");
      kit.setContext(150_000);
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.fail();
      await kit.hooks.get("turn.start")!(kit.$, { text: "implement it", turnId: "lv1" }, async (e: unknown) => e);
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "lv1", index: 0 }, (e: { model: string }) => answeredBy(e.model ?? "claude-opus-5-6")));
      await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", context_tokens: 150_000 }, async (e: unknown) => e);
      kit.setSessionModel(live);
      kit.setTier("sonnet");
      let sent = "";
      await kit.hooks.get("turn.start")!(kit.$, { text: "now the next part", turnId: "lv2" }, async (e: unknown) => e);
      await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: "lv2", index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
      assert.equal(sent, "claude-opus-5-6");
    });
});

describe("register: model spellings (2026-09-29)", () => {
  const stepWith = async (kit: ReturnType<typeof load>, id: string, text: string, engine: string, usageModel?: string) => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    let sent = "";
    let out = "";
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine, effort: "medium" }, (e: { model: string }) => {
        sent = e.model;
        return (async function* () {
          yield { kind: "text", index: 0, text: "ok", ref: 1 };
          // The provider's spelling of what the router sent, when it sent that.
          const answered = usageModel !== undefined && sameModelAs(usageModel, e.model) ? usageModel : e.model;
          yield { kind: "stop", stopReason: "end_turn", usage: { model: answered, input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 0 } };
        })();
      }),
    )) as { kind: string; text?: string }[];
    for (const c of chunks) if (c.kind === "text") out += c.text;
    return { sent, line: out.split("\n")[0]! };
  };

  test("an alias from /model (opusplan) is not held to as a model", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setSessionModel("opusplan");
    kit.setContext(120_000);
    kit.setTier("sonnet");
    const t1 = await stepWith(kit, "op1", "implement cursor pagination", "claude-sonnet-5-6");
    assert.equal(t1.sent, "claude-sonnet-5-6");
    assert.doesNotMatch(t1.line, /kept opus/);
  });

  for (const spelling of ["claude-sonnet-5-6@20260901", "us.anthropic.claude-sonnet-5-6-v1:0"])
    test(`a provider's spelling in usage (${spelling}) keeps the turn routed, so /jev tiers off applies`, async () => {
      const kit = load({ JEV_ROUTER_PRICE_CHECK: "0" });
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.setContext(20_000);
      kit.setTier("sonnet");
      const t1 = await stepWith(kit, "us1", "plan it", "claude-opus-5-6", spelling);
      assert.equal(t1.sent, "claude-sonnet-5-6");
      await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "tiers off sonnet" }, async (e: unknown) => e);
      kit.setTier("fable");
      const t2 = await stepWith(kit, "us2", "and the next part", "claude-opus-5-6");
      assert.ok(!t2.sent.includes("sonnet"), t2.sent);
    });

  test("a kept turn goes out in the engine's own spelling", async () => {
    const kit = load();
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setSessionModel("claude-opus-5-6[1m]");
    kit.setContext(120_000);
    kit.setTier("sonnet");
    const t1 = await stepWith(kit, "sp1", "implement it", "claude-opus-5-6");
    assert.equal(t1.sent, "claude-opus-5-6");
  });
});

describe("register: a tier's own alias stands for its model (2026-09-29)", () => {
  const stepOn = async (kit: ReturnType<typeof load>, id: string, text: string, engine: string) => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    let sent = "";
    let out = "";
    const chunks = (await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0, model: engine, effort: "medium" }, (e: { model: string }) => {
        sent = e.model;
        return (async function* () {
          yield { kind: "text", index: 0, text: "ok", ref: 1 };
          yield { kind: "stop", stopReason: "end_turn", usage: { model: e.model, input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 0 } };
        })();
      }),
    )) as { kind: string; text?: string }[];
    for (const c of chunks) if (c.kind === "text") out += c.text;
    return { sent, line: out.split("\n")[0]! };
  };
  for (const alias of ["opus", "opus[1m]"])
    test(`a session on ${alias} keeps its warm cache on the first routed turn`, async () => {
      const kit = load();
      kit.setSessionModel(alias);
      kit.setContext(120_000);
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.setTier("sonnet");
      const t = await stepOn(kit, "al1", "implement it", "claude-opus-5-6");
      assert.equal(t.sent, "claude-opus-5-6");
      assert.match(t.line, /kept opus/);
    });
  test("a hold on a version guessed from `opus` goes out as the engine's own Opus", async () => {
    const kit = load();
    kit.setSessionModel("opus");
    kit.setContext(120_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("sonnet");
    const t = await stepOn(kit, "oo1", "implement it", "claude-opus-4-1");
    assert.equal(t.sent, "claude-opus-4-1", "kept is kept: no cold switch to another Opus");
  });
  test("every step of a turn held on `opus` goes out as the engine's own Opus, and the history says so", async () => {
    const kit = load();
    kit.setSessionModel("opus");
    kit.setContext(120_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("sonnet");
    await kit.hooks.get("turn.start")!(kit.$, { text: "implement it", turnId: "ms1" }, async (e: unknown) => e);
    const sent: string[] = [];
    for (let i = 0; i < 3; i++)
      await collect(
        kit.hooks.get("turn.step")!(kit.$, { turnId: "ms1", index: i, model: "claude-opus-4-1", effort: "medium" }, (e: { model: string }) => {
          sent.push(e.model);
          return (async function* () {
            yield { kind: "text", index: 0, text: "ok", ref: i + 1 };
            yield { kind: "stop", stopReason: i < 2 ? "tool_use" : "end_turn", usage: { model: e.model, input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 0 } };
          })();
        }),
      );
    assert.deepEqual(sent, ["claude-opus-4-1", "claude-opus-4-1", "claude-opus-4-1"]);
    const status = (await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "" }, async (e: unknown) => e)) as { text: string };
    assert.doesNotMatch(status.text, /asked/);
  });
  for (const mode of ["reload", "resume"] as const)
    test(`a warm Opus the router routed stays after a ${mode} of an \`opus\` session`, async () => {
      const g = globalThis as { __jevRouterNewest?: number; __jevRouterLive?: unknown };
      const store = new Map<string, unknown>();
      const mk = () => {
        const k = load(undefined, { store, id: "sess-RR" });
        k.setContext(800);
        k.setSessionModel("opus");
        return k;
      };
      const a = mk();
      await a.hooks.get("session.start")!(a.$, {}, async (e: unknown) => e);
      a.setTier("sonnet");
      await stepOn(a, "rr1", "implement it", "claude-opus-4-1");
      a.setTier("opus");
      await stepOn(a, "rr2", "plan it", "claude-opus-4-1");
      g.__jevRouterNewest = undefined;
      g.__jevRouterLive = undefined;
      await new Promise((r) => setTimeout(r, 5));
      const b = mk();
      if (mode === "resume")
        await b.hooks.get("classic.SessionStart")!(b.$, { source: "resume", model: "opus", context_tokens: 800 }, async (e: unknown) => e);
      await b.hooks.get("session.start")!(b.$, {}, async (e: unknown) => e);
      b.setTier("opus");
      const t3 = await stepOn(b, "rr3", "and the next part", "claude-opus-4-1");
      assert.equal(t3.sent, "claude-opus-5-6", "the routed Opus is warm; the engine's older one is not");
    });
  test("after a resume naming `opus`, a held turn goes out as the engine's own Opus", async () => {
    // A process started by the resume itself: no session.start first.
    const kit = load();
    kit.setSessionModel("opus");
    kit.setContext(120_000);
    await kit.hooks.get("classic.SessionStart")!(kit.$, { source: "resume", model: "opus", context_tokens: 120_000 }, async (e: unknown) => e);
    kit.setTier("sonnet");
    const t = await stepOn(kit, "ro1", "implement it", "claude-opus-4-1");
    assert.equal(t.sent, "claude-opus-4-1");
  });
  for (const tier of ["opus", "sonnet"] as const)
    test(`once a response names the model, the alias's guess is gone (/model to an older Opus, the router ${tier})`, async () => {
      const kit = load();
      kit.setSessionModel("opus");
      kit.setContext(120_000);
      await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
      kit.setTier("opus");
      await stepOn(kit, "sg1", "implement it", "claude-opus-5-6");
      kit.setSessionModel("claude-opus-5");
      kit.setTier(tier, "xhigh");
      const t2 = await stepOn(kit, "sg2", "refactor the parser across files", "claude-opus-5");
      assert.equal(t2.sent, "claude-opus-5-6", "the warm Opus, not a cold older one");
    });
  test("a provider's spelling of the session model is not priced as a switch to itself", async () => {
    const kit = load();
    kit.setSessionModel("claude-opus-5-6@20260901");
    kit.setContext(120_000);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("opus");
    const t = await stepOn(kit, "vx1", "plan it", "claude-opus-5-6@20260901");
    assert.equal(t.sent, "claude-opus-5-6@20260901");
    assert.doesNotMatch(t.line, /kept claude/);
  });
});

describe("register: on Pro nothing ever runs on Fable", () => {
  const started = async (env: Record<string, string | undefined> = {}) => {
    const kit = load({ JEV_ROUTER_PLAN: undefined, ...env });
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    kit.setTier("fable", "xhigh");
    return kit;
  };
  const turn = async (kit: ReturnType<typeof load>, id: string, text: string) => {
    await kit.hooks.get("turn.start")!(kit.$, { text, turnId: id }, async (e: unknown) => e);
    let sent = "";
    await collect(kit.hooks.get("turn.step")!(kit.$, { turnId: id, index: 0 }, (e: { model: string }) => ((sent = e.model), answeredBy(e.model))));
    return sent;
  };
  const spawn = async (kit: ReturnType<typeof load>, model: string | undefined) => {
    let sent: string | undefined;
    await kit.hooks.get("agent.spawn")!(
      kit.$,
      { prompt: "review the design", description: "Review", subagentType: "general-purpose", fork: false, ...(model === undefined ? {} : { model }) },
      async (e: { model?: string }) => ((sent = e.model), { agentId: `a-${model}` }),
    );
    return sent;
  };
  const run = (kit: ReturnType<typeof load>, args: string) => kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args }) as Promise<{ text: string }>;

  test("no plan set is Pro, and the router is not even offered it", async () => {
    for (const plan of [undefined, "", "pro", "Pro ", "enterprise"]) {
      const kit = await started({ JEV_ROUTER_PLAN: plan });
      assert.equal(await turn(kit, "p1", "design the migration"), "claude-opus-5-6", String(plan));
      assert.deepEqual(kit.asked()[0]!.body.levels, [0, 1, 2]);
    }
    const max = await started({ JEV_ROUTER_PLAN: "max" });
    assert.equal(await turn(max, "p2", "design the migration"), "claude-fable-5-2");
  });

  test("not when the prompt names it, and not through /jev tiers", async () => {
    const kit = await started();
    assert.equal(await turn(kit, "p3", "use fable and plan it"), "claude-opus-5-6");
    assert.match((await run(kit, "tiers on fable")).text, /not in the pro plan/);
    assert.equal(await turn(kit, "p4", "design the migration"), "claude-opus-5-6");
  });

  test("a prompt that names it gets Opus, the heaviest the plan covers, however light the question", async () => {
    const kit = await started();
    kit.setTier("haiku", "low");
    assert.equal(await turn(kit, "h1", "use fable. what is 3+3?"), "claude-opus-5-6");
    assert.match((await run(kit, "")).text, /opus·(?:medium|high) .*you picked fable, not in your plan/);
    assert.equal(await turn(kit, "h2", "use haiku. what is 3+3?"), "claude-haiku-5-5");
    assert.equal(await turn(kit, "h3", "don't use fable. what is 3+3?"), "claude-haiku-5-5");
    kit.fail();
    assert.equal(await turn(kit, "h4", "use fable. what is 3+3?"), "claude-opus-5-6", "also when the router does not answer");
    await run(kit, "tiers off opus");
    assert.equal(await turn(kit, "h5", "use fable. what is 3+3?"), "claude-sonnet-5-6", "the heaviest that is left");
  });

  test("not by a subagent that names it: that one runs on the heaviest tier the plan covers", async () => {
    const kit = await started();
    for (const named of ["fable", "fable[1m]", "claude-fable-5-2"]) assert.equal(await spawn(kit, named), "claude-opus-5-6", named);
    kit.setTier("haiku", "low");
    assert.equal(await spawn(kit, "fable"), "claude-opus-5-6", "however light the task");
    assert.equal(await spawn(kit, undefined), "claude-haiku-5-5", "one that names nothing is routed");
    kit.fail();
    assert.equal(await spawn(kit, "fable"), "claude-opus-5-6");
    const asked = kit.fetches();
    assert.equal(await spawn(kit, "sonnet"), "sonnet", "any other named model is the caller's");
    assert.equal(kit.fetches(), asked);
  });

  test("while an offer runs it can be chosen, named and asked for by a subagent, until the router says otherwise", async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const kit = await started();
    kit.setTier("fable", "xhigh", { offer: until });
    assert.equal(await turn(kit, "o1", "use fable and plan it"), "claude-fable-5-2", "named in the very first prompt");
    assert.deepEqual([kit.asked()[0]!.body.levels, kit.asked()[0]!.body.offer_levels], [[0, 1, 2], [3]]);
    assert.equal(await turn(kit, "o2", "design the migration"), "claude-fable-5-2");
    assert.equal(await spawn(kit, "fable"), "fable");
    assert.match((await run(kit, "")).text, new RegExp(`plan\\s+pro, with fable through ${until}`));
    kit.fail();
    assert.equal(await turn(kit, "o3", "and the rollback?"), "claude-fable-5-2", "no answer: it stays where it was");
    // Switched off on the page before its last day.
    kit.setTier("fable", "xhigh");
    assert.equal(await turn(kit, "o4", "use fable and plan the rollback"), "claude-opus-5-6");
    assert.equal(await spawn(kit, "fable"), "claude-opus-5-6");
    assert.match((await run(kit, "")).text, /plan\s+pro: fable never chosen/);
    const fresh = await started();
    fresh.setTier("fable", "xhigh", { offer: until });
    assert.equal(await spawn(fresh, "fable"), "claude-fable-5-2", "the spawn's own answer opens it too");
  });

  test("an offer that is over opens nothing, and /jev tiers off keeps Fable out of one that runs", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const over = await started();
    over.setTier("fable", "xhigh", { offer: day(1) });
    assert.equal(await turn(over, "e1", "design the migration"), "claude-fable-5-2");
    over.setTier("opus", "high", { offer: day(-1) });
    assert.equal(await turn(over, "e2", "use fable and plan it"), "claude-opus-5-6");
    assert.equal(await spawn(over, "fable"), "claude-opus-5-6");
    const dropped = await started();
    dropped.setTier("fable", "xhigh", { offer: day(1) });
    await run(dropped, "tiers off fable");
    await turn(dropped, "e3", "design the migration");
    assert.equal(dropped.asked()[0]!.body.offer_levels, undefined);
    assert.equal(await turn(dropped, "e4", "use fable and plan it"), "claude-opus-5-6");
  });

  test("on Max a subagent that names it gets it", async () => {
    const kit = await started({ JEV_ROUTER_PLAN: "max" });
    assert.equal(await spawn(kit, "fable"), "fable");
    assert.equal(kit.fetches(), 0);
  });
});

test("register: a subagent's own turn.start changes nothing of its spawn or of the main loop (2027-01-02)", async () => {
  const kit = load({ JEV_ROUTER_PLAN: "pro" });
  const step = async (turnId: string, agentId?: string) => {
    let sent: { model?: string; effort?: string } = {};
    await collect(
      kit.hooks.get("turn.step")!(kit.$, { turnId, index: 0, model: "claude-opus-5-6", ...(agentId ? { agentId } : {}) }, (e: { model: string }) => ((sent = e), answeredBy(e.model))),
    );
    return sent.model;
  };
  kit.setTier("haiku", "low");
  await kit.hooks.get("turn.start")!(kit.$, { text: "ask an agent", turnId: "main" }, async (e: unknown) => e);
  await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "say ok", description: "d", fork: false, model: "fable" }, async () => ({ agentId: "agent-1" }));
  const asked = kit.fetches();
  kit.setTier("sonnet", "medium");
  await kit.hooks.get("turn.start")!(kit.$, { text: "say ok", turnId: "sub", agentId: "agent-1" }, async (e: unknown) => e);
  assert.equal(kit.fetches(), asked, "its task is not judged a second time");
  assert.equal(await step("sub", "agent-1"), "claude-opus-5-6", "Fable on Pro is Opus");
  assert.equal(await step("main"), "claude-haiku-5-5", "and the reply it belongs to goes on as it was");
});

describe("register: the router's address and key", () => {
  test("go together in one request, to that address only", async () => {
    const kit = load({ ROUTER_BASE_URL: "https://router.example/v1/" });
    await kit.hooks.get("turn.start")!(kit.$, { text: "fix it", turnId: "r1" }, async (e: unknown) => e);
    assert.equal(kit.fetches(), 1);
    assert.equal(kit.asked()[0]!.url, "https://router.example/v1/decide");
    assert.equal(kit.asked()[0]!.authorization, "Bearer test-key");
  });

  test("a subagent's question says it is one", async () => {
    const kit = load();
    await kit.hooks.get("agent.spawn")!(kit.$, { prompt: "count the files", fork: false }, async () => ({ agentId: "a1" }));
    assert.equal(kit.asked()[0]!.body.client, "Claude Code (subagent)");
    assert.equal(kit.asked()[0]!.body.previous, undefined, "it starts an empty conversation");
  });

  test("/jev names the router and what is missing, never the key", async () => {
    const jev = async (env: Record<string, string | undefined>) => {
      const kit = load(env);
      return (await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args: "" })).text as string;
    };
    assert.match(await jev({}), /router\s+router\.example/);
    assert.doesNotMatch(await jev({}), /test-key/);
    assert.match(await jev({ ROUTER_API_KEY: undefined }), /router\s+NOT SET UP — ROUTER_API_KEY is not set/);
  });
});

test("register: what version 1 left in the store is cleared at the first save", async () => {
  const shared = { store: new Map<string, unknown>([["ledger:2026-12-30:old", []], ["catalog:v1", {}], ["models:v1", {}], ["session:other", { v: 1 }]]), id: "sess-V2" };
  const kit = load(undefined, shared);
  await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
  await kit.hooks.get("turn.start")!(kit.$, { text: "fix it", turnId: "v1" }, async (e: unknown) => e);
  assert.deepEqual([...shared.store.keys()].filter((k) => /^(ledger|catalog|models)/.test(k)), []);
  assert.ok(shared.store.has("session:other"), "sessions are pruned by their own rule");
});

describe("register: what the engine's loader accepts (2026-10-21)", () => {
  test("no noun of `$` is passed or read as a value; it is only ever called", async () => {
    // `claude plugin validate` rejects a module that does (Claude Code 2.1.306):
    // "$.store is used as a value … $ is always spelled $.noun.event(…)".
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../hooks/", import.meta.url);
    const bad: string[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      readFileSync(new URL(f, dir), "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
          if (/\$\.[a-z]+(?!\.[a-z])\b(?!\()/.test(line.replace(/\$\.[a-z]+\.[a-z]+/g, "")))
            bad.push(`${f}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(bad, []);
  });
});


describe("register: display channels (AssistantMessage, ui.log fallback, prompt.context)", () => {
  const boot = async (
    over: Record<string, string | undefined> = {},
    surfaces: string[] = ["orca"],
    shared?: { store: Map<string, unknown>; id: string },
  ) => {
    const kit = load({ JEV_ROUTER_DISPLAY: undefined, ...over }, shared);
    kit.setSurfaces(surfaces);
    await kit.hooks.get("session.start")!(kit.$, {}, async (e: unknown) => e);
    return kit;
  };
  type Kit = Awaited<ReturnType<typeof boot>>;

  const jev = async (kit: Kit, args = "") =>
    (await kit.hooks.get('command.run:{"command":"jev"}')!(kit.$, { args })).text as string;

  const renderAssistant = async (
    kit: Kit,
    args: { requestId: string; text: string; isFirstOfReply?: boolean; surface?: string; isSummary?: true },
  ) => {
    const hook = kit.hooks.get('ui.render:{"component":"AssistantMessage"}')!;
    const out = await hook(
      kit.$,
      {
        surface: args.surface ?? "orca",
        component: "AssistantMessage",
        requestId: args.requestId,
        props: {
          text: args.text,
          isFirstOfReply: args.isFirstOfReply ?? true,
          ...(args.isSummary ? { isSummary: true as const } : {}),
        },
      },
      async (e: { props: { text: string } }) => e,
    );
    return out.props.text as string;
  };

  test("auto mode on a UI surface leaves model text clean and draws route + summary via AssistantMessage", async () => {
    const kit = await boot();
    kit.setTier("opus");
    await kit.hooks.get("turn.start")!(kit.$, { text: "fix the bug", turnId: "d1" }, async (e: unknown) => e);
    const chunks = await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "d1", model: "claude-opus-5-6" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );

    const streamedText = chunks.filter((c: { kind: string }) => c.kind === "text").map((c: { text: string }) => c.text).join("");
    assert.equal(streamedText, "reply", "model transcript text carries neither route line nor summary");
    assert.deepEqual(kit.logs(), [], "ui.log is not used when AssistantMessage renders");

    const drawn = await renderAssistant(kit, { requestId: "msg-1", text: "reply", isFirstOfReply: true });
    assert.match(drawn, /^> ✳️ opus · high · score 2\.00 code · mobius-1 · \d+ms\n\n---\n\nreply\n\n```\nopus-5-6 ✓/);
    // Fallback timer was cancelled by AssistantMessage, so firing it does nothing.
    await kit.fireRenderFallback();
    assert.deepEqual(kit.logs(), []);
    assert.match(await jev(kit), /announce\s+on, auto → AssistantMessage \(orca\)/);
  });

  test("multi-step reply puts route on the first text block and summary on the last", async () => {
    const kit = await boot();
    kit.setTier("opus");
    await kit.hooks.get("turn.start")!(kit.$, { text: "inspect and edit", turnId: "d2" }, async (e: unknown) => e);
    await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "d2", model: "claude-opus-5-6" },
        async function* () {
          yield { kind: "text", index: 0, text: "Checking file.", ref: 1 };
          yield { kind: "stop", stopReason: "tool_use", usage: usage("claude-opus-5-6"), ref: 2 };
        },
      ),
    );
    await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "d2", model: "claude-opus-5-6" },
        async function* () {
          yield { kind: "text", index: 0, text: "Updated cleanly.", ref: 3 };
          yield { kind: "stop", stopReason: "end_turn", usage: usage("claude-opus-5-6"), ref: 4 };
        },
      ),
    );

    const first = await renderAssistant(kit, { requestId: "msg-a", text: "Checking file.", isFirstOfReply: true });
    const last = await renderAssistant(kit, { requestId: "msg-b", text: "Updated cleanly.", isFirstOfReply: false });
    assert.match(first, /^> ✳️ opus · high/);
    assert.doesNotMatch(first, /opus-5-6 ✓/);
    assert.doesNotMatch(last, /^> ✳️/);
    assert.match(last, /Updated cleanly\.\n\n```\nopus-5-6 ✓/);

    // isSummary blocks are passed through untouched.
    const summaryBlock = await renderAssistant(kit, { requestId: "msg-s", text: "Checking file.", isSummary: true });
    assert.equal(summaryBlock, "Checking file.");
  });

  test("bound AssistantMessage decorations survive a reload/resume via snapshot", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-deco" };
    const a = await boot({}, ["desktop"], shared);
    a.setTier("sonnet", "medium");
    await a.hooks.get("turn.start")!(a.$, { text: "rename var", turnId: "r1" }, async (e: unknown) => e);
    await collect(
      a.hooks.get("turn.step")!(
        a.$,
        { turnId: "r1", model: "claude-sonnet-5-6" },
        () => answeredBy("claude-sonnet-5-6"),
      ),
    );
    const before = await renderAssistant(a, { requestId: "msg-persist", text: "reply", surface: "desktop" });
    assert.match(before, /^> ✳️ sonnet/);

    // Reload a fresh copy on the same session store and render by requestId.
    const b = await boot({}, ["desktop"], shared);
    const after = await renderAssistant(b, { requestId: "msg-persist", text: "reply", surface: "desktop" });
    assert.equal(after, before);
  });

  test("auto mode falls back to $.ui.log when AssistantMessage is never raised, and upgrades if it fires later", async () => {
    const kit = await boot({}, ["orca"]);
    kit.setTier("opus");
    await kit.hooks.get("turn.start")!(kit.$, { text: "hello", turnId: "f1" }, async (e: unknown) => e);
    const chunks = await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "f1", model: "claude-opus-5-6" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(chunks.filter((c: { kind: string }) => c.kind === "text").map((c: { text: string }) => c.text).join(""), "reply");
    assert.deepEqual(kit.logs(), [], "waits for the grace period before falling back");

    await kit.fireRenderFallback();
    assert.equal(kit.logs().length, 2, "logs route line and summary once");
    assert.match(kit.logs()[0]!, /^✳️ opus · high · score 2\.00 code/);
    assert.match(kit.logs()[1]!, /^opus-5-6 ✓ high/);
    assert.match(await jev(kit), /announce\s+on, auto → ui\.log fallback \(AssistantMessage not raised on orca\)/);

    // Next turn logs immediately without waiting for the timer.
    await kit.hooks.get("turn.start")!(kit.$, { text: "next", turnId: "f2" }, async (e: unknown) => e);
    await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "f2", model: "claude-opus-5-6" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(kit.logs().length, 4);

    // If AssistantMessage later fires on a surface, auto upgrades back to render.
    await renderAssistant(kit, { requestId: "msg-late", text: "other", surface: "orca" });
    assert.match(await jev(kit), /announce\s+on, auto → AssistantMessage \(orca\)/);
  });

  test("auto mode uses inline when no UI surface is attached (headless -p)", async () => {
    const kit = await boot({}, []);
    kit.setTier("opus");
    await kit.hooks.get("turn.start")!(kit.$, { text: "headless", turnId: "h1" }, async (e: unknown) => e);
    const chunks = await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "h1", model: "claude-opus-5-6" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );
    const text = chunks.filter((c: { kind: string }) => c.kind === "text").map((c: { text: string }) => c.text).join("");
    assert.match(text, /^> ✳️ opus · high/);
    assert.match(text, /opus-5-6 ✓/);
    assert.match(await jev(kit), /announce\s+on, auto → inline \(no UI surface\)/);
  });

  test("/jev display switches modes and persists across reload", async () => {
    const shared = { store: new Map<string, unknown>(), id: "sess-disp" };
    const kit = await boot({}, ["desktop"], shared);
    assert.match(await jev(kit, "display log"), /Display mode: log/);
    assert.match(await jev(kit), /announce\s+on, via ui\.log/);

    await kit.hooks.get("turn.start")!(kit.$, { text: "hi", turnId: "m1" }, async (e: unknown) => e);
    const chunks = await collect(
      kit.hooks.get("turn.step")!(
        kit.$,
        { turnId: "m1", model: "claude-opus-5-6" },
        () => answeredBy("claude-opus-5-6"),
      ),
    );
    assert.equal(chunks.filter((c: { kind: string }) => c.kind === "text").map((c: { text: string }) => c.text).join(""), "reply");
    assert.equal(kit.logs().length, 2);

    const reloaded = await boot({}, ["desktop"], shared);
    assert.match(await jev(reloaded), /announce\s+on, via ui\.log/);
  });

  test("prompt.context explains router markers when active and omits them when off or quiet", async () => {
    const kit = await boot();
    const runContext = async () =>
      (await kit.hooks.get("prompt.context")!(
        kit.$,
        { blocks: [{ name: "claudeMd", text: "rules" }] },
        async (e: { blocks: { name: string; text: string }[] }) => ({ blocks: e.blocks }),
      )) as { blocks: { name: string; text: string }[] };

    const active = await runContext();
    assert.equal(active.blocks.some((b) => b.name === ROUTER_CONTEXT_NAME), true);

    await jev(kit, "quiet");
    const quiet = await runContext();
    assert.equal(quiet.blocks.some((b) => b.name === ROUTER_CONTEXT_NAME), false);

    await jev(kit, "loud");
    await jev(kit, "off");
    const off = await runContext();
    assert.equal(off.blocks.some((b) => b.name === ROUTER_CONTEXT_NAME), false);
  });
});
