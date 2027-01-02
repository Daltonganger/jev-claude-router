import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  asAsked,
  capTo,
  ceilingAt,
  ceilingOf,
  decisionOf,
  DEFAULT_CEILING,
  EFFORTS,
  effortNamed,
  excludedTiers,
  FIRST_TURN_EFFORT,
  firstTurnEffort,
  forcedDecision,
  MODEL_OF,
  offeredTiers,
  planExcludes,
  overrideAllowedOf,
  parseOverride,
  planOf,
  priceCheckOf,
  priceHold,
  skipsRouter,
  TIERS,
  UPGRADE_MAX_USD,
  upgradeMaxOf,
  withCeiling,
  type Decision,
  type Effort,
} from "../hooks/policy.ts";
import { switchVerdict } from "../hooks/pricing.ts";
import type { Answer } from "../hooks/router.ts";

const at = (tier: Decision["tier"], effort: Effort = "low"): Decision => ({ tier, model: MODEL_OF[tier], effort });
const answer = (over: Partial<Answer> = {}): Answer => ({
  tier: "opus",
  score: 1.8,
  domain: "code",
  effort: "high",
  held: null,
  decider: "mobius-1",
  failed: null,
  ...over,
});

describe("the router's answer as a decision", () => {
  test("the level's model and effort, with what it was decided on", () => {
    assert.deepEqual(decisionOf(answer()), { ...at("opus", "high"), score: 1.8, domain: "code", decider: "mobius-1" });
    for (const tier of TIERS) assert.match(MODEL_OF[tier], /^claude-(haiku|sonnet|opus|fable)-/);
  });

  test("why it stayed, or why there is no score, comes along", () => {
    assert.equal(decisionOf(answer({ held: "short follow-up" })).stayed, "short follow-up");
    const none = decisionOf(answer({ score: null, domain: null, decider: null, effort: null, failed: "vllm: HTTP 429" }), at("opus", "xhigh"));
    assert.deepEqual(none, { ...at("opus", "xhigh"), failed: "vllm: HTTP 429" }, "at the effort the conversation runs");
    assert.equal(decisionOf(answer({ effort: null })).effort, "medium", "nothing running");
  });

  test("a named tier needs no answer, and runs at medium", () => {
    assert.deepEqual(forcedDecision("sonnet"), { ...at("sonnet", "medium"), forced: true });
  });
});

describe("the tiers on offer", () => {
  test("Pro leaves out Fable, whatever is turned off; Max and API cover every tier", () => {
    assert.deepEqual(offeredTiers([], "pro"), ["haiku", "sonnet", "opus"]);
    assert.deepEqual(offeredTiers([], "max"), [...TIERS]);
    assert.deepEqual(offeredTiers([], "api"), [...TIERS]);
    assert.deepEqual(offeredTiers(["haiku"], "pro"), ["sonnet", "opus"]);
    assert.deepEqual(offeredTiers([], "pro", "2999-01-01"), [...TIERS], "in an offer");
    assert.deepEqual(offeredTiers([], "pro", "2026-11-16"), ["haiku", "sonnet", "opus"], "after one");
    const lastSecond = Date.parse("2027-01-16T23:59:59Z");
    assert.deepEqual([planExcludes("pro", "2027-01-16", lastSecond), planExcludes("pro", "2027-01-16", lastSecond + 1000)], [[], ["fable"]], "through its last day");
    assert.deepEqual(offeredTiers(["haiku", "sonnet", "opus"], "pro"), ["haiku", "sonnet", "opus"], "never Fable as what is left");
  });

  test("only max and api are another plan than Pro", () => {
    for (const raw of [undefined, "", "pro", "PRO", "team", "maximum"]) assert.equal(planOf(raw), "pro", String(raw));
    assert.equal(planOf(" Max "), "max");
    assert.equal(planOf("API"), "api");
  });

  test("turning every tier off turns none off, and an unknown name is ignored", () => {
    assert.deepEqual(offeredTiers(excludedTiers("haiku,sonnet,opus,fable"), "max"), [...TIERS]);
    assert.deepEqual([...excludedTiers("fable, nonsense")], ["fable"]);
    assert.deepEqual([...excludedTiers(undefined)], []);
  });
});

describe("a switch held for its price", () => {
  const dear = switchVerdict("fable", "haiku", 200_000, 1500);
  const cheap = switchVerdict("fable", "haiku", 2_000, 1500);

  test("one that does not pay stays, and says what it would have cost", () => {
    // 200k of context: haiku's cold write plus the return to fable dwarf the output saved.
    const held = priceHold({ ...at("haiku"), score: 0.2, decider: "mobius-1" }, at("fable", "high"), dear);
    assert.deepEqual(held, {
      ...at("fable", "low"),
      score: 0.2,
      decider: "mobius-1",
      held: "haiku",
      heldModel: MODEL_OF.haiku,
      heldCost: { stay: dear.stay, go: dear.go },
    });
  });

  test("one that pays goes through, and so does one nothing is known about", () => {
    assert.deepEqual(priceHold(at("haiku"), at("fable"), cheap), at("haiku"));
    assert.deepEqual(priceHold(at("haiku"), at("fable"), null), at("haiku"));
    assert.deepEqual(priceHold(at("haiku"), null, dear), at("haiku"));
  });

  test("a tier that is not offered is never held to", () => {
    assert.deepEqual(priceHold(at("haiku"), at("fable"), dear, offeredTiers([], "pro")), at("haiku"));
  });

  test("the same model in the session's own spelling is no switch", () => {
    const running = { ...at("opus"), model: "claude-opus-5-6[1m]" };
    assert.deepEqual(priceHold(at("opus", "high"), running, null), { ...running, effort: "high" });
  });
});

describe("a prompt that starts with NOJEV", () => {
  test("is not the router's", () => {
    for (const text of ["NOJEV fix the bug", "nojev: fix the bug", "  NoJev, fix the bug", "no-jev fix it", "@nojev fix it", "NOJEV", "NOJEV\nfix it"])
      assert.equal(skipsRouter(text), true, text);
  });

  test("only at the very start, and only as a word of its own", () => {
    for (const text of [
      "fix the bug NOJEV",
      "why does NOJEV exist?",
      "please NOJEV",
      "nojevx fix it",
      "nojev-ish fix it",
      "no jev needed",
      "use opus",
      "",
    ])
      assert.equal(skipsRouter(text), false, text);
  });
});

describe("a tier named in the prompt", () => {
  test("is read from the verbs that mean 'run on'", () => {
    assert.equal(parseOverride("use opus for this"), "opus");
    // Negations the audit found forcing the tier they refused (2026-09-23).
    assert.equal(parseOverride("I don't want you to use haiku"), null);
    assert.equal(parseOverride("we don't need to use opus here"), null);
    assert.equal(parseOverride("you shouldn't have to use fable"), null);
    // …while a tag question is still an ask.
    assert.equal(parseOverride("why don't you use opus"), "opus");
    assert.equal(parseOverride("go with fable, do more research"), "fable");
    assert.equal(parseOverride("switch to haiku"), "haiku");
    assert.equal(parseOverride("run this on sonnet"), "sonnet");
    assert.equal(parseOverride("do it using opus"), "opus");
    assert.equal(parseOverride("go with haiku"), "haiku");
  });

  test("a model id names its tier too", () => {
    assert.equal(parseOverride("use claude-opus-5-6"), "opus");
    assert.equal(parseOverride("switch to claude-haiku-5-5"), "haiku");
  });

  test("case does not matter", () => {
    assert.equal(parseOverride("USE OPUS"), "opus");
    assert.equal(parseOverride("Go With Fable"), "fable");
  });

  test("the tier names as ordinary words are left alone", () => {
    for (const text of [
      "search for opus docs",
      "notes on haiku poetry",
      "write a sonnet",
      "what is the fable about",
      "the opus tier is expensive",
      "for haiku, what is the price",
      "I'm happy with opus so far",
      "compatible with haiku",
      "deal with fable later",
      "I'm using opus for comparison",
      "use sonnet-level thinking",
      "when using sonnet-level caching",
    ]) {
      assert.equal(parseOverride(text), null, text);
    }
  });

  test("negations are skipped and the last affirmative match wins", () => {
    assert.equal(parseOverride("don't use haiku, use opus"), "opus");
    assert.equal(parseOverride("Dont use haiku, use opus"), "opus");
    assert.equal(parseOverride("never use fable for this"), null);
    assert.equal(parseOverride("do not use sonnet"), null);
    assert.equal(parseOverride("not using opus today"), null);
    assert.equal(parseOverride("I don't want to use haiku"), null);
    assert.equal(parseOverride("do not try to use opus"), null);
    assert.equal(parseOverride("never ever use fable"), null);
    assert.equal(parseOverride("I won't use haiku"), null);
    assert.equal(parseOverride("can't use sonnet for this"), null);
    assert.equal(parseOverride("avoid using opus"), null);
    assert.equal(parseOverride("stop using haiku"), null);
    assert.equal(parseOverride("please don't use haiku"), null);
    assert.equal(parseOverride("why not use opus"), "opus");
    assert.equal(parseOverride("don't use haiku use opus"), "opus");
    assert.equal(parseOverride("don't use haiku and use opus"), "opus");
    assert.equal(parseOverride("won't use haiku then use opus"), "opus");
    assert.equal(parseOverride("doesn't use opus"), null);
    assert.equal(parseOverride("didn't use opus"), null);
    assert.equal(parseOverride("shouldn't use opus"), null);
    assert.equal(parseOverride("wouldn't use opus"), null);
    assert.equal(parseOverride("mustn't use opus"), null);
    assert.equal(parseOverride("can not use opus"), null);
    assert.equal(parseOverride("couldn't use opus"), null);
    // Spaced forms of the same modals, not just their contractions — a prior
    // version had "shouldn't"/"wouldn't"/"couldn't" and "won't" but not their
    // spaced equivalents, so these read as affirmative and forced the very
    // tier the sentence refused.
    assert.equal(parseOverride("we should not use haiku for this"), null);
    assert.equal(parseOverride("I would not use opus for that"), null);
    assert.equal(parseOverride("we could not use fable"), null);
    assert.equal(parseOverride("I will not use haiku"), null);
    assert.equal(parseOverride("must not use opus"), null);
    assert.equal(parseOverride("may not use fable"), null);
    assert.equal(parseOverride("stop using haiku and use opus"), "opus");
    assert.equal(parseOverride("avoid using haiku, use opus"), "opus");
    assert.equal(
      parseOverride("please stop using haiku and switch to opus"),
      "opus",
    );
    assert.equal(parseOverride("I don’t want to use haiku"), null); // U+2019
    assert.equal(parseOverride("Stop what you are doing and use opus"), "opus");
    assert.equal(parseOverride("Never mind. Use opus."), "opus");
    assert.equal(
      parseOverride("don't forget to write tests. Also use opus."),
      "opus",
    );
    assert.equal(
      parseOverride("I can't believe it works. Switch to haiku."),
      "haiku",
    );
    assert.equal(
      parseOverride("You may not want this, but use opus"),
      "opus",
    );
    assert.equal(parseOverride("use haiku. Never mind, use opus"), "opus");
    assert.equal(
      parseOverride("Stop what you're doing and use opus"),
      "opus",
    );
    assert.equal(
      parseOverride("please stop what you're doing and use opus"),
      "opus",
    );
    assert.equal(parseOverride("don't — use opus"), "opus");
    assert.equal(parseOverride("don't… use opus"), "opus");
    assert.equal(parseOverride("avoid haiku — use opus"), "opus");
    assert.equal(parseOverride("avoid haiku and use opus"), "opus");
    assert.equal(parseOverride("Stop and use opus"), "opus");
    assert.equal(parseOverride("why don't you use opus"), "opus");
    assert.equal(parseOverride("can't you use opus?"), "opus");
    assert.equal(parseOverride("won't you use opus"), "opus");
    assert.equal(parseOverride("don't use haiku never use opus"), null);
    assert.equal(parseOverride("don't use haiku. never use opus"), null);
    assert.equal(
      parseOverride("never use haiku, use opus, don't use sonnet"),
      "opus",
    );
  });

  test("a tier the environment excluded cannot be named back in", () => {
    const offered = offeredTiers(excludedTiers("fable"), "max");
    assert.equal(parseOverride("use fable", offered), null);
    assert.equal(parseOverride("use opus", offered), "opus");
  });

  test("no name is null, and an unknown name is no name", () => {
    assert.equal(parseOverride("just rename it"), null);
    assert.equal(parseOverride("use gpt-5"), null);
    assert.equal(parseOverride(""), null);
  });

});

describe("the effort ceiling", () => {
  test("the engine has five efforts and so does the ladder", () => {
    assert.deepEqual(EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
  });

  test("the default ceiling is xhigh on every tier, matching the engine's own default", () => {
    assert.deepEqual(ceilingOf(undefined), ceilingAt(DEFAULT_CEILING));
    assert.deepEqual(ceilingOf(""), ceilingAt("xhigh"));
  });

  test("one word raises or lowers every tier; tier:effort pairs adjust some", () => {
    assert.deepEqual(ceilingOf("medium"), ceilingAt("medium"));
    assert.deepEqual(ceilingOf("fable:medium, opus:high"), {
      ...ceilingAt("xhigh"),
      fable: "medium",
      opus: "high",
    });
  });

  test("off and none lift the ceiling, which is max", () => {
    assert.deepEqual(ceilingOf("off"), ceilingAt("max"));
    assert.equal(effortNamed("none"), "max");
    assert.equal(effortNamed("ultra"), null);
  });

  test("a typo leaves the default rather than opening the ceiling", () => {
    assert.deepEqual(ceilingOf("xhgih"), ceilingAt("xhigh"));
    assert.deepEqual(ceilingOf("fable:ultra,sonnet:medium"), {
      ...ceilingAt("xhigh"),
      sonnet: "medium",
    });
  });

  test("what the router asks for above the ceiling is capped, and kept", () => {
    const capped = capTo(at("fable", "max"), ceilingAt("medium"));
    assert.equal(capped.effort, "medium");
    assert.equal(capped.cappedEffort, "max");
  });

  test("at or under the ceiling nothing changes", () => {
    const low = at("haiku", "low");
    assert.equal(capTo(low, ceilingAt("medium")), low);
    const exact = at("opus", "xhigh");
    assert.equal(capTo(exact, ceilingAt("xhigh")), exact);
    assert.equal(capTo(exact, ceilingAt("xhigh")).cappedEffort, undefined);
  });

  test("the ceiling is per tier", () => {
    const ceiling = withCeiling(ceilingAt("medium"), "xhigh", ["fable"]);
    assert.equal(capTo(at("fable", "xhigh"), ceiling).effort, "xhigh");
    assert.equal(capTo(at("opus", "xhigh"), ceiling).effort, "medium");
  });

  test("withCeiling copies rather than mutating", () => {
    const base = ceilingAt("medium");
    withCeiling(base, "max");
    assert.deepEqual(base, ceilingAt("medium"));
  });
});

describe("what the engine runs on a first turn", () => {
  test("fable's medium is sent as high, since that is what runs, and the router's ask is kept", () => {
    const sent = firstTurnEffort(at("fable", "medium"));
    assert.equal(sent.effort, "high");
    assert.equal(sent.askedEffort, "medium");
    assert.deepEqual(asAsked(sent), at("fable", "medium"));
  });

  test("every other effort on fable, and every effort elsewhere, is sent as is", () => {
    for (const e of ["low", "high", "xhigh", "max"] as const) {
      const d = at("fable", e);
      assert.equal(firstTurnEffort(d), d);
    }
    for (const t of ["haiku", "sonnet", "opus"] as const) {
      const d = at(t, "medium");
      assert.equal(firstTurnEffort(d), d);
      assert.equal(asAsked(d), d);
    }
  });

  test("the table is the whole quirk, so removing a row restores the router's ask", () => {
    assert.deepEqual(FIRST_TURN_EFFORT, { fable: { medium: "high" } });
  });
});

describe("upgradeMaxOf", () => {
  test("dollars, off, or the default", () => {
    assert.equal(upgradeMaxOf(undefined), UPGRADE_MAX_USD);
    assert.equal(upgradeMaxOf("2.5"), 2.5);
    assert.equal(upgradeMaxOf("$3"), 3);
    assert.equal(upgradeMaxOf("0"), 0);
    assert.equal(upgradeMaxOf("off"), null);
    assert.equal(upgradeMaxOf("junk"), UPGRADE_MAX_USD);
    assert.equal(upgradeMaxOf("-1"), UPGRADE_MAX_USD);
  });
});

describe("a tier named in pasted or quoted text is not an instruction", () => {
  test("only the person's own words route", () => {
    const pasted = '\n\n<pasted_content id="1">\n# Handoff\n4. Forced override `use opus for this: …` → your pick\n</pasted_content id="1">\n';
    assert.equal(parseOverride(pasted), null, "inside pasted content");
    assert.equal(parseOverride(`${pasted}\nuse fable to plan the fixes`), "fable", "own words after a paste");
    assert.equal(parseOverride("the handoff says `use opus for this`"), null, "inline code");
    assert.equal(parseOverride("see:\n```\nuse opus for this\n```"), null, "code block");
    assert.equal(parseOverride("> use opus for this\nwhat does that mean?"), null, "quoted line");
    assert.equal(parseOverride("use opus for this"), "opus", "plain, still works");
  });
});

describe("a tier named inside double quotes is being quoted, not asked for", () => {
  test("straight and curly quotes", () => {
    assert.equal(parseOverride('my colleague wrote "use opus for this" in a doc; what did they mean?'), null);
    assert.equal(parseOverride("my colleague wrote “use opus for this” in a doc"), null);
    assert.equal(parseOverride('use fable to explain what "use opus" means'), "fable", "own words outside the quotes still count");
  });
});

describe("policy: audit regressions (2026-09-28)", () => {
  test("the sonnet tier runs the current Sonnet", () => {
    assert.equal(MODEL_OF.sonnet, "claude-sonnet-5-6");
  });
});

describe("parseOverride: talk about a tier is not a request to run on it (2026-09-29)", () => {
  test("questions, descriptions, refusals and quotes do not force a tier", () => {
    for (const text of [
      "should I use opus or sonnet for this?",
      "why do we use haiku for the classifier?",
      "Explain when to use fable vs opus",
      "Refactor config so that production workloads use sonnet by default",
      "I told you not to use haiku",
      "no need to use opus here",
      "I don't think we should use opus",
      "rather than use opus, just fix the typo",
      "the README says 'use opus' for planning",
      "look at this:\n    // use opus\nwhat is it for?",
    ])
      assert.equal(parseOverride(text), null, text);
  });
  test("a request addressed to the model still does", () => {
    for (const [text, tier] of [
      ["please use opus", "opus"],
      ["Can you use fable for this?", "fable"],
      ["let's switch to haiku", "haiku"],
      ["I want you to use opus", "opus"],
      ["ok, use sonnet", "sonnet"],
      ["just use opus", "opus"],
    ] as const)
      assert.equal(parseOverride(text), tier, text);
  });
});

describe("env parsers (2026-09-29)", () => {
  test("JEV_ROUTER_EXCLUDE takes commas, semicolons or spaces", () => {
    assert.deepEqual([...excludedTiers("haiku;sonnet")].sort(), ["haiku", "sonnet"]);
    assert.deepEqual([...excludedTiers("haiku sonnet")].sort(), ["haiku", "sonnet"]);
  });
  test("JEV_ROUTER_UPGRADE_MAX refuses negatives and hex", () => {
    assert.equal(upgradeMaxOf("-1"), UPGRADE_MAX_USD);
    assert.equal(upgradeMaxOf("0x10"), UPGRADE_MAX_USD);
    assert.equal(upgradeMaxOf("$2.5"), 2.5);
    assert.equal(upgradeMaxOf("off"), null);
  });
});


describe("parseOverride: requests phrased every which way still route (2026-09-29)", () => {
  test("requests route", () => {
    for (const text of ["Can we use opus?","can we switch to opus","Could we use opus","yes use opus","Yeah use opus here","hey use opus","Hmm use opus","again use opus","Maybe use opus","for this one use opus","This time use opus","From now on use opus","Sounds good! For the refactor use opus","I'd prefer you use opus","You can use opus","feel free to use opus","Let me use opus","I said use opus","- use opus","* use opus","• use opus","1) use opus","Tasks:\n- fix login\n- use opus for this","\tuse opus","Notes:\n    use opus for this","Fix 'em all, use opus for the users' page","Use opus.","now use fable to plan","go ahead and use opus","then, use opus","Let's use opus","please use opus","Can you use fable for this?","let's switch to haiku","I want you to use opus","ok, use sonnet","just use opus","I'd like to use fable here","use opus for this","why don't you use opus","why not use opus","can't you use opus?","won't you use opus","don't use haiku, use opus","don't use haiku use opus","stop using haiku and use opus","Stop what you are doing and use opus","You may not want this, but use opus","avoid haiku — use opus"]) assert.notEqual(parseOverride(text), null, JSON.stringify(text));
  });
  test("talk about a tier does not", () => {
    for (const text of ["should I use opus or sonnet for this?","why do we use haiku for the classifier?","Explain when to use fable vs opus","Refactor config so that production workloads use sonnet by default","I told you not to use haiku","no need to use opus here","I don't think we should use opus","rather than use opus, just fix the typo","the README says 'use opus' for planning","look at this:\n    // use opus\nwhat is it for?","we use sonnet in prod","do not use sonnet","never use fable for this","I don't want to use haiku","how to use opus","which to use opus","the jobs use haiku"]) assert.equal(parseOverride(text), null, JSON.stringify(text));
  });
});

describe("parseOverride against the labelled corpus (2026-09-29)", async () => {
  const { OVERRIDE_CORPUS, OVERRIDE_CORPUS_MORE, OVERRIDE_CORPUS_ROUND5, OVERRIDE_CORPUS_ROUND7 } = await import("./fixtures/override-corpus.ts");
  // Phrasings a regex reads wrong on purpose, each for a reason: a question
  // that ends in an order, a quoted route with a clause break inside it,
  // code with a colon, and "can we" asked about an example. Any other
  // disagreement is a regression.
  const KNOWN = new Set([
    "isn't it better to use opus? do it",
    "the regex matches use opus and switch to fable",
    "CHANGELOG: route to opus on override",
    "  if tier == x: use opus",
    "can we use opus in the README example?",
    // "we need to" is how a request is often put, and a colon opens a
    // clause that may be an order (`TODO: use opus`) or a quote.
    "We need to switch to haiku in the nightly job",
    "The docs say: use opus for refactors",
  ]);
  test("every labelled prompt reads as labelled, bar the known few", () => {
    const wrong = [...OVERRIDE_CORPUS, ...OVERRIDE_CORPUS_MORE, ...OVERRIDE_CORPUS_ROUND5, ...OVERRIDE_CORPUS_ROUND7]
      .filter(([text, tier]) => !KNOWN.has(text) && parseOverride(text) !== tier)
      .map(([text, tier]) => `${JSON.stringify(text)}: want ${tier}, got ${parseOverride(text)}`);
    assert.deepEqual(wrong, []);
  });
});

describe("parseOverride stays fast on long prompts (2026-09-29)", () => {
  test("20k characters of route phrases and negations parse in well under a second", () => {
    for (const unit of ["don't use opus ", "use opus "]) {
      const text = unit.repeat(Math.ceil(20_000 / unit.length));
      const start = performance.now();
      parseOverride(text);
      assert.ok(performance.now() - start < 500, `${unit}: ${Math.round(performance.now() - start)}ms`);
    }
  });
});

describe("round-6 parser agreement (2026-09-29)", () => {
  test("every on/off setting reads none as off", () => {
    for (const f of [overrideAllowedOf, priceCheckOf]) assert.equal(f("none"), false, f.name);
  });
  test("JEV_ROUTER_CEILING takes semicolons and spaces between parts", () => {
    for (const raw of ["fable:medium;opus:high", "fable:medium opus:high", "fable: medium, opus: high"]) {
      const c = ceilingOf(raw);
      assert.deepEqual([c.fable, c.opus], ["medium", "high"], raw);
    }
  });
  test("a cut long prompt does not join a phrase across the cut", () => {
    assert.equal(parseOverride(`${"a".repeat(9_997)}use${"b".repeat(15_000)}opus${"c".repeat(9_996)}`), null);
  });
});

describe("backticked tier after any route verb (2026-09-29)", () => {
  test("switch over to, run this on and route to take a backticked tier", () => {
    for (const text of ["switch over to `opus`", "run this on `opus`", "route to `opus`", "switch the model to `opus`"]) assert.equal(parseOverride(text), "opus", text);
  });
});

describe("ownWords is linear on unclosed openings (2026-09-29)", () => {
  test("100k of '<pasted_content ' or '<task-notification ' is quick, and closed blocks still go", async () => {
    const { ownWords } = await import("../hooks/policy.ts");
    for (const open of ["<pasted_content ", "<task-notification "]) {
      const t = performance.now();
      ownWords(open.repeat(100_000 / open.length));
      assert.ok(performance.now() - t < 200, open);
    }
    assert.equal(ownWords("a <pasted_content id=1>use opus</pasted_content> b").includes("opus"), false);
    assert.equal(ownWords("a <pasted_contents>use opus").includes("opus"), true);
  });
});
