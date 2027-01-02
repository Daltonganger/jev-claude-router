import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { answerOf, askRouter, routerOf, shortError, TIMEOUT_MS, type AskArgs, type HttpInitLike } from "../hooks/router.ts";
import { MODEL_OF, TIERS } from "../hooks/policy.ts";

const KEY = "sk-router-123456";
const router = routerOf("https://router.example", KEY);
const reply = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ level: 2, score: 1.83, domain: "code", effort: "high", held: null, decider: "mobius-1", failed: null, ms: 190, ...over });

/** Asks with a fake fetch that answers `text`, or does what it is told. */
function kit(over: Partial<AskArgs> = {}, text = reply(), status = 200) {
  const sent: { url: string; init: HttpInitLike }[] = [];
  let clock = 1000;
  const args: AskArgs = {
    fetch: async (url, init) => {
      sent.push({ url, init: init! });
      clock += 190;
      return { ok: status === 200, status, text };
    },
    sleep: () => new Promise(() => {}),
    router,
    text: "fix the login",
    offered: TIERS,
    now: () => clock,
    ...over,
  };
  return { sent, ask: () => askRouter(args), body: () => JSON.parse(sent[0]!.init.body!) };
}

describe("the router's address and key", () => {
  test("an address is the same with a slash or /v1 at its end, and keeps its own path", () => {
    for (const base of ["https://router.example", "https://router.example/", "https://router.example/v1", " https://router.example/v1/ "])
      assert.deepEqual(routerOf(base, KEY), { ok: true, url: "https://router.example/v1/decide", key: KEY });
    assert.equal((routerOf("https://host.example/router/v1", KEY) as { url: string }).url, "https://host.example/router/v1/decide");
  });

  test("anything the key should not travel to, or with, is refused, and the reason never holds the key", () => {
    for (const [base, key, reason] of [
      [undefined, KEY, /ROUTER_BASE_URL is not set/],
      ["https://router.example", undefined, /ROUTER_API_KEY is not set/],
      ["http://router.example", KEY, /must use https/],
      ["https://me:pw@router.example", KEY, /must not carry a login/],
      ["router.example", KEY, /not a valid URL/],
      ["https://router.example", `${KEY}\nX-Evil: 1`, /a key cannot have/],
    ] as const) {
      const got = routerOf(base, key);
      assert.equal(got.ok, false);
      assert.match((got as { reason: string }).reason, reason);
      assert.doesNotMatch((got as { reason: string }).reason, /sk-router|pw@/);
    }
  });
});

describe("asking the router", () => {
  test("sends the text, the levels on offer and what runs, with the key as a bearer token", async () => {
    const k = kit({ offered: ["haiku", "sonnet", "opus"], running: { tier: "opus", model: MODEL_OF.opus, effort: "high" } });
    const asked = await k.ask();
    assert.equal(k.sent[0]!.url, "https://router.example/v1/decide");
    assert.equal(k.sent[0]!.init.method, "POST");
    assert.equal(k.sent[0]!.init.headers!.authorization, `Bearer ${KEY}`);
    assert.deepEqual(k.body(), { text: "fix the login", levels: [0, 1, 2], previous: 2, previous_effort: "high", client: "Claude Code" });
    assert.deepEqual(asked, {
      ok: true,
      ms: 190,
      answer: { tier: "opus", score: 1.83, domain: "code", effort: "high", held: null, decider: "mobius-1", failed: null, offer: null },
    });
  });

  test("with nothing running it says nothing about it", async () => {
    const k = kit({ client: "Claude Code (subagent)" });
    await k.ask();
    assert.deepEqual(Object.keys(k.body()).sort(), ["client", "levels", "text"]);
    assert.equal(k.body().client, "Claude Code (subagent)");
  });

  test("a tier the plan covers only during an offer is accepted only with one", async () => {
    const pro = { offered: ["haiku", "sonnet", "opus"], onOffer: ["fable"] } as const;
    const open = kit(pro, reply({ level: 3, offer: "2027-01-16" }));
    const asked = await open.ask();
    assert.deepEqual([open.body().levels, open.body().offer_levels], [[0, 1, 2], [3]]);
    assert.ok(asked.ok);
    assert.deepEqual([asked.answer.tier, asked.answer.offer], ["fable", "2027-01-16"]);
    for (const offer of [null, undefined, "", "yes", true, 20270116])
      assert.equal((await kit(pro, reply({ level: 3, offer })).ask()).ok, false, String(offer));
  });

  test("with no router set up, or nothing to ask, no request goes out", async () => {
    const none = kit({ router: routerOf(undefined, KEY) });
    assert.deepEqual(await none.ask(), { ok: false, reason: "ROUTER_BASE_URL is not set", ms: 0 });
    const blank = kit({ text: "  \n" });
    assert.equal((await blank.ask()).ok, false);
    assert.equal(none.sent.length + blank.sent.length, 0);
  });

  test("an error, another answer, a throw and a timeout each have their reason", async () => {
    const reason = async (k: ReturnType<typeof kit>) => {
      const asked = await k.ask();
      return asked.ok ? "ok" : asked.reason;
    };
    assert.equal(await reason(kit({}, "", 401)), "HTTP 401");
    assert.match(await reason(kit({}, "<html>login</html>")), /something else than a decision/);
    assert.equal(
      await reason(kit({ fetch: () => { throw new Error(`jev: $.http.fetch(https://router.example) failed: refused Bearer ${KEY}`); } })),
      "request failed: refused Bearer …",
    );
    const slow = kit({ fetch: () => new Promise(() => {}), sleep: async () => {} });
    assert.equal(await reason(slow), `timed out after ${TIMEOUT_MS}ms`);
  });

  test("the wait ends with the answer, and a turn given up ends at once", async () => {
    let ended = false;
    const k = kit({
      sleep: (_ms, options) =>
        new Promise((_, reject) => options!.signal!.addEventListener("abort", () => ((ended = true), reject(new Error("aborted"))))),
    });
    await k.ask();
    assert.ok(ended, "no timer is left running");

    const ac = new AbortController();
    let request: AbortSignal | undefined;
    const given = kit({ signal: ac.signal, fetch: (_url, init) => ((request = init!.signal), new Promise(() => {})) }).ask();
    ac.abort();
    assert.deepEqual(await given, { ok: false, reason: "ceded", ms: 0 });
    assert.ok(request!.aborted, "the request goes with it");
  });
});

describe("the router's answer", () => {
  test("no decision model answered: the level stands, with the reason", () => {
    const a = answerOf(reply({ score: null, domain: null, effort: null, decider: null, failed: "vllm: HTTP 429" }))!;
    assert.deepEqual([a.tier, a.score, a.effort, a.failed], ["opus", null, null, "vllm: HTTP 429"]);
  });

  test("a level that is none, or was not offered, is no answer", () => {
    for (const level of [4, -1, 1.5, "opus", null, undefined]) assert.equal(answerOf(reply({ level })), null, String(level));
    assert.equal(answerOf(reply({ level: 3 }), ["haiku", "sonnet", "opus"]), null, "Fable on Pro");
    for (const text of ["", "null", "[]", "3", "{"]) assert.equal(answerOf(text), null, text);
  });

  test("an effort or a score it does not know is left out, not guessed", () => {
    const a = answerOf(reply({ effort: "turbo", score: "high", domain: 7 }))!;
    assert.deepEqual([a.effort, a.score, a.domain], [null, null, null]);
  });
});

describe("shortError", () => {
  test("one short line without the key, whatever was thrown", () => {
    assert.equal(shortError(new Error(`bad key ${KEY}\r\n# heading`), KEY), "bad key … # heading");
    assert.equal(shortError("x".repeat(200)).length, 58);
    for (const odd of [undefined, 7, "", "  ", {}]) assert.equal(shortError(odd), "unknown error");
  });
});
