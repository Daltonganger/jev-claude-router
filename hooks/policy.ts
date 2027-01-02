/**
 * What is Claude's own in routing: the tiers and their models, what the plan
 * covers, and what a switch may cost. Which tier a prompt belongs on is
 * 2631-Router's to say (router.ts), by the same rules as for every other
 * client.
 *
 * Nothing here touches the engine or the network, so it runs under plain
 * `node` in tests.
 */

import type { Answer } from "./router.ts";
import { fitsWindow, sameModelAs, tierOfModel, type SwitchVerdict } from "./pricing.ts";

export type Tier = "haiku" | "sonnet" | "opus" | "fable";

/** The efforts the engine accepts, low to high. There is no rung above max. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type Decision = {
  tier: Tier;
  model: string;
  effort: Effort;
  /**
   * Nobody chose this tier: it is what the session was running on. Its cache
   * is real, so a switch away is priced against it, but no go-ahead continues
   * it.
   */
  session?: true;
  /** The router's score, 0 to 3, and the kind of question that weighed most. Absent when it was not asked. */
  score?: number;
  domain?: string;
  /** The decision model that answered. */
  decider?: string;
  /** Why the router kept the conversation where it was although the score falls in another level. */
  stayed?: string;
  /**
   * Why there was no score (the router out of reach, or no decision model
   * answering it), when the turn ran on a tier all the same.
   */
  failed?: string;
  /**
   * The tier the router named, when the price or the window kept the turn on
   * the previous one instead. Absent on a turn that went where it pointed.
   */
  held?: Tier;
  /**
   * The model that tier would have run on. Usually implied by `held`; it
   * differs when the session runs a model off the ladder (`claude-opus-5`)
   * and the router named the same tier: the same rung, a different cache.
   */
  heldModel?: string;
  /** The two prices the hold was decided between, when it was the cost of the switch. */
  heldCost?: { stay: number; go: number; limit?: number };
  /** The context the turn carries, when the tier named cannot take a prompt this long. */
  heldWindow?: number;
  /**
   * The tier the turn had to leave because the context no longer fits it,
   * when the move went only as far up as it had to (not to the router's pick).
   */
  outgrew?: Tier;
  /** The router's pick, when the turn moved up only part of the way to it. */
  wanted?: Tier;
  /** The tier was named in the prompt itself ("use opus"), so the router was not asked. */
  forced?: true;
  /** The tier named, when the plan does not cover it: this is the heaviest one it does cover. */
  unpaid?: Tier;
  /** The effort asked for, when the tier's ceiling capped this turn. */
  cappedEffort?: Effort;
  /**
   * The effort asked for, when `effort` is instead what the engine runs on a
   * conversation's first turn (see `FIRST_TURN_EFFORT`).
   */
  askedEffort?: Effort;
};

/** Light to heavy: the router's levels 0 to 3. */
export const TIERS: readonly Tier[] = ["haiku", "sonnet", "opus", "fable"];

export const EFFORTS: readonly Effort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Model ids as the engine names them. */
export const MODEL_OF: Record<Tier, string> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
};

/** Tiers dropped from the question entirely, lowercase, from the env var. */
export function excludedTiers(raw: string | undefined): Set<Tier> {
  // Commas, semicolons or spaces between the names.
  const names = (raw ?? "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(
    names.filter((n): n is Tier => (TIERS as string[]).includes(n)),
  );
}

export type Plan = "pro" | "max" | "api";

/**
 * The tiers a plan does not cover. Fable is not in Pro's usage limits: it runs
 * on paid usage credits from the first token (support.claude.com, article
 * 15424964), so on Pro nothing here ever chooses it, save while an offer runs.
 */
const PLAN_EXCLUDES: Record<Plan, readonly Tier[]> = { pro: ["fable"], max: [], api: [] };

/**
 * What the plan leaves out today. Anthropic now and then includes Fable in Pro
 * for a week; the last day of such an offer is set on the router's page, and
 * comes with every answer. It ends by itself, also when no answer comes.
 */
export function planExcludes(plan: Plan, offer: string | null = null, now = Date.now()): readonly Tier[] {
  return offer !== null && new Date(now).toISOString().slice(0, 10) <= offer ? [] : PLAN_EXCLUDES[plan];
}

/** `JEV_ROUTER_PLAN`. Anything but `max` or `api`, or nothing at all, is Pro: the plan on which a guess costs nothing. */
export function planOf(raw: string | undefined): Plan {
  const plan = (raw ?? "").trim().toLowerCase();
  return plan === "max" || plan === "api" ? plan : "pro";
}

/**
 * The tiers that can be chosen, in ladder order: what the plan covers, less
 * the ones turned off. Turning off every one of them turns off none, since a
 * turn has to run somewhere; the plan's own exclusions always stand.
 */
export function offeredTiers(off: Iterable<Tier>, plan: Plan, offer: string | null = null): Tier[] {
  const left = planExcludes(plan, offer);
  const covered = TIERS.filter((t) => !left.includes(t));
  const dropped = new Set(off);
  const kept = covered.filter((t) => !dropped.has(t));
  return kept.length > 0 ? kept : covered;
}

/**
 * The router's answer as a decision. With no decision model answering it, the
 * effort is the one the conversation runs at.
 */
export function decisionOf(answer: Answer, running: Decision | null = null): Decision {
  return {
    tier: answer.tier,
    model: MODEL_OF[answer.tier],
    effort: answer.effort ?? running?.effort ?? "medium",
    ...(answer.score !== null ? { score: answer.score } : {}),
    ...(answer.domain !== null ? { domain: answer.domain } : {}),
    ...(answer.decider !== null ? { decider: answer.decider } : {}),
    ...(answer.held !== null ? { stayed: answer.held } : {}),
    ...(answer.failed !== null ? { failed: answer.failed } : {}),
  };
}

/** What a turn keeps of the router's answer when it runs on another tier than the one named. */
function answered(d: Decision): Partial<Decision> {
  const { score, domain, decider, failed, forced, unpaid } = d;
  return {
    ...(score !== undefined ? { score } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(decider !== undefined ? { decider } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(forced !== undefined ? { forced } : {}),
    ...(unpaid !== undefined ? { unpaid } : {}),
  };
}

/**
 * Holds a switch on the tier the last turn used when the move costs more than
 * it is worth (`verdict`, computed by the caller from the context size: for a
 * downgrade, whether it saves anything; for an upgrade, whether it costs more
 * than the limit over staying; null when price checks are off or nothing is
 * known). Only the model is held: the effort asked for is sent per request and
 * costs no cache. A tier that is not offered is never held to.
 */
export function priceHold(
  fresh: Decision,
  previous: Decision | null,
  verdict: SwitchVerdict | null,
  offered: readonly Tier[] = TIERS,
): Decision {
  if (previous === null) return fresh;
  // The model, not the tier: a session on `claude-opus-5` that stays on opus
  // is still a switch, to `claude-opus-5-6` and a cold cache. The engine's
  // `[1m]` suffix or a provider's spelling is not a different model, and the
  // session's own spelling is what is sent back, so nothing changes under it.
  if (sameModelAs(fresh.model, previous.model))
    return fresh.model === previous.model ? fresh : { ...fresh, model: previous.model };
  if (verdict === null || !verdict.hold || !offered.includes(previous.tier)) return fresh;
  return {
    ...answered(fresh),
    tier: previous.tier,
    model: previous.model,
    effort: fresh.effort,
    held: fresh.tier,
    heldModel: fresh.model,
    heldCost: {
      stay: verdict.stay,
      go: verdict.go,
      ...(verdict.limit !== undefined ? { limit: verdict.limit } : {}),
    },
  };
}

/**
 * Keeps a turn off a tier whose window it does not fit: on the tier already
 * running when that one takes it, otherwise nowhere (null), so the caller's
 * own step-up runs instead. A `use haiku` at 300k is refused the same way;
 * the API would refuse it with "Prompt is too long", and did, three times in
 * a week. `offered` refuses `previous` as a landing spot when it has been
 * turned off since it started running, even though it still fits — the
 * caller still sees `previous` was non-null (nothing here nulls it), so its
 * own step-up runs from `decision.tier` rather than giving up outright.
 */
export function withinWindow(
  decision: Decision,
  previous: Decision | null,
  contextTokens: number,
  offered: readonly Tier[] = TIERS,
): Decision | null {
  if (fitsWindow(decision.tier, contextTokens)) return decision;
  if (
    previous === null ||
    !fitsWindow(previous.tier, contextTokens) ||
    !offered.includes(previous.tier)
  )
    return null;
  return {
    // A named tier that does not fit is still the person's pick.
    ...answered(decision),
    tier: previous.tier,
    model: previous.model,
    effort: decision.effort,
    held: decision.tier,
    heldModel: decision.model,
    heldWindow: contextTokens,
  };
}

/**
 * The decision a session is already running on, for the turns the router
 * did not route: a resumed session, `/jev on` after a stretch off, a plugin
 * loaded into a live session. Its cache is what the first routed turn's
 * switch is priced against. Null for a model off the ladder.
 */
export function sessionDecision(model: string): Decision | null {
  // A spelling a snapshot could not hold (a control character, markdown, a
  // runaway length) is not adopted: saved, it would lose the whole state.
  if (!MODEL_ID.test(model)) return null;
  // An alias that names no one model (`opusplan` runs Sonnet outside plan
  // mode; `default` is whatever the account gets) makes no placeholder, so
  // nothing is held to a model not running. A tier's own alias (`opus`,
  // `sonnet[1m]`) runs that tier's model, and stands for it.
  if (AMBIGUOUS_ALIAS.test(model)) return null;
  const plainAlias = TIER_ALIAS.exec(model);
  if (plainAlias) {
    const tier = plainAlias[1]!.toLowerCase() as Tier;
    return { tier, model: MODEL_OF[tier], effort: "medium", session: true };
  }
  const tier = tierOfModel(model);
  if (tier === null) return null;
  return { tier, model, effort: "medium", session: true };
}

/**
 * A model id as the engine spells one — `claude-opus-5-5[1m]`, a Bedrock id
 * or ARN, a Vertex path, `+build` — and nothing the route line (a rendered
 * blockquote) would read as markdown: no spaces, parentheses or emphasis.
 */
export const MODEL_ID = /^[\w.:/@+\[\]-]{1,512}$/;

/** A tier's own alias (`opus`, `sonnet[1m]`): its tier is known, its version is not. */
export const TIER_ALIAS = /^(opus|sonnet|haiku|fable)(?:\[1m\])?$/i;

/** A model alias that names no one model: a placeholder cannot be made of it. */
export const AMBIGUOUS_ALIAS = /^(?:opusplan|default|best)(?:\[1m\])?$/i;

/**
 * A turn the engine started, not the person: its "say what you are doing,
 * then continue" nudge when a turn has run long without a reply. Graded, its
 * text would move the model under a task that is mid-flight; the turn
 * continues instead.
 */
const NUDGE = /^\s*The user hasn't heard from you in a while/i;

export function isEngineNudge(text: string): boolean {
  return NUDGE.test(normalizeQuotes(text));
}

/**
 * A prompt that opens with `NOJEV` (any case, also `no-jev`, optionally
 * `@`-prefixed or followed by `:`/`,`/`-`) is the person's word that this
 * turn is not the router's: it is not asked and the session's own model
 * answers. Only the very start counts, so a prompt that merely mentions
 * the word ("why does NOJEV exist?") is routed as usual.
 */
const NO_ROUTER = /^\s*@?no-?jev(?![\w-])/i;

export function skipsRouter(text: string): boolean {
  return NO_ROUTER.test(normalizeQuotes(text));
}

/**
 * Whether natural-language tier overrides ("use opus") are honored.
 * On by default; `JEV_ROUTER_ALLOW_OVERRIDE=0` disables them.
 */
export function overrideAllowedOf(raw: string | undefined): boolean {
  return !flagOff(raw);
}

/** The words every on/off setting reads as off: `0`, `false`, `no`, `off`, `none`. */
export function flagOff(raw: string | undefined): boolean {
  const flag = (raw ?? "").trim().toLowerCase();
  return flag === "0" || flag === "false" || flag === "no" || flag === "off" || flag === "none";
}

/** A plain decimal (`12`, `0.5`, `1000.`, `.5`): no sign, hex or exponent, the same for every setting. */
export const PLAIN_DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * A tier named in the prompt: "use opus", "go with fable", "switch to haiku",
 * "run this on sonnet", "do it using opus". Only verbs that actually mean
 * "run on" are accepted; bare "on"/"for"/"with"/"using" are not (they turned
 * "happy with opus" and "I'm using opus for comparison" into routes). A bare
 * tier glued to another word ("sonnet-level") is not a name either. Negations
 * skip only the first run-on *or* bare `using <tier>` after them, so
 * "stop using haiku and use opus" still forces opus. A model id names its
 * tier too. Returns the tier, or null when none is named or not offered.
 */
/** The verbs that route, shared by OVERRIDE and the backticked-tier unwrap in ownWords. */
const ROUTE_VERB =
  "use|do (?:it |this )?using|switch(?:ing)?(?: over| back)?(?: (?:the )?model)? to|route to|run (?:it |this )?on|go with";

const OVERRIDE = new RegExp(
  `\\b(?:${ROUTE_VERB})\\s+(?:claude-)?(haiku|sonnet|opus|fable)(?:-\\d+)*(?![\\w-])`,
  "gi",
);

/**
 * Bare `using <tier>` is not an override, but it can absorb a negation so a
 * later affirmative is not wrongly skipped ("stop using haiku and use opus").
 */
const USING_SINK =
  /\busing\s+(?:claude-)?(?:haiku|sonnet|opus|fable)(?:-\d+)*(?![\w-])/gi;

/** Bare `<tier>` after `avoid`/`stop` only ("avoid haiku and use opus"). */
const BARE_TIER_SINK =
  /\b(?:claude-)?(?:haiku|sonnet|opus|fable)(?:-\d+)*(?![\w-])/gi;

/**
 * Negation starters. Bare `\bnot` is omitted: "why not use opus" is
 * affirmative. `never mind` is omitted (`never(?!\s+mind)`). Every modal's
 * contracted AND spaced form is included ("shouldn't"/"should not",
 * "won't"/"will not", ...) — a prior version had the contractions but
 * missed the spaced form for should/would/could/will, so "we should not use
 * haiku" read as affirmative and forced the very tier it refused.
 */
const OVERRIDE_NEGATION_AT =
  /\b(?:do\s*n'?t|doesn'?t|didn'?t|won'?t|will\s+not|wouldn'?t|would\s+not|shouldn'?t|should\s+not|mustn'?t|couldn'?t|could\s+not|can(?:'?t|not|\s+not)|never(?!\s+mind)|avoid|stop|do\s+not|must\s+not|may\s+not)\b/gi;

/**
 * Words allowed between a negation and its target. Anything else (you, what,
 * doing, and, …) means the negation is discourse/rhetorical, not "don't use".
 */
const NEGATION_BRIDGE =
  /^(?:\s+(?:want|to|try|ever|really|please|just|even|still|actually|also|need|have|you\s+to))*\s*$/i;

/** Fold typographic apostrophes so iOS/macOS quotes match the ASCII forms. */
function normalizeQuotes(text: string): string {
  return text.replace(/[‘’ʼ]/g, "'");
}

/**
 * The words of a prompt that are the person's own: without pasted content
 * (the engine wraps it in `<pasted_content>` tags), code blocks and spans,
 * and quoted lines. A handoff or log pasted in can say "use opus" as an
 * example; that is not an instruction to route there.
 */
/**
 * `text` without its `<tag …>…</tag>` blocks, found by hand: the pattern
 * this replaces rescanned to the end from every unclosed opening (a paste
 * of 100k `<pasted_content ` took half a second).
 */
function withoutBlocks(text: string, tag: string): string {
  const OPEN = `<${tag}`;
  const CLOSE = `</${tag}`;
  let out = "";
  let pos = 0;
  let at = text.indexOf(OPEN);
  while (at !== -1) {
    const next = text[at + OPEN.length];
    if (next !== undefined && /\w/.test(next)) {
      at = text.indexOf(OPEN, at + 1);
      continue;
    }
    const openEnd = text.indexOf(">", at);
    if (openEnd === -1) break;
    const close = text.indexOf(CLOSE, openEnd + 1);
    if (close === -1) break;
    const closeEnd = text.indexOf(">", close);
    if (closeEnd === -1) break;
    out += `${text.slice(pos, at)} `;
    pos = closeEnd + 1;
    at = text.indexOf(OPEN, pos);
  }
  return out + text.slice(pos);
}

export function ownWords(text: string): string {
  return withoutBlocks(withoutBlocks(text, "pasted_content"), "task-notification")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    // A tier alone in backticks after a route verb is the person's own ask
    // ("use `opus`"), not code: unwrapped before code spans go.
    .replace(new RegExp(`\\b(${ROUTE_VERB})\\s+\`((?:claude-)?(?:haiku|sonnet|opus|fable)(?:-\\d+)*)\``, "gi"), "$1 $2")
    .replace(/`[^`\n]*`/g, " ")
    // A code comment on a line of its own, outside a fence: `// use opus`.
    .replace(/^[ \t]*\/\/.*$/gm, " ")
    // A phrase in double quotes is being quoted, not said: "use opus".
    .replace(/"[^"\n]{1,200}"/g, " ")
    .replace(/\u201c[^\u201d\n]{1,200}\u201d/g, " ")
    // Single quotes too, around a short phrase with no punctuation inside:
    // the README says 'use opus'. An apostrophe (don't, 'em, users') is not
    // a quote: it does not both open after a space and close before one
    // around a phrase that short and plain.
    .replace(/(^|[\s(])['\u2018][^'\u2018\u2019\n.,;:!?]{1,60}['\u2019](?=[\s.,;:!?)]|$)/g, "$1 ")
    .replace(/^[ \t]*>.*$/gm, " ");
}

/** How much of the person's own words a named tier is looked for in. */
const OWN_WORDS_MAX = 20_000;

export function parseOverride(
  text: string,
  offered: readonly Tier[] = TIERS,
): Tier | null {
  // A tier named in a prompt past this many characters is in a paste the
  // engine did not mark; the person's own ask is at the start or the end.
  const own = normalizeQuotes(ownWords(text));
  // Joined with a sentence break, so a phrase cannot form across the cut
  // ("…use" + "opus…" from "user" and "octopus").
  const normalized = own.length <= OWN_WORDS_MAX ? own : `${own.slice(0, OWN_WORDS_MAX / 2)}\n.\n${own.slice(-OWN_WORDS_MAX / 2)}`;
  const matches = [...normalized.matchAll(OVERRIDE)];
  const negated = negatedAt(normalized, matches);
  let named: Tier | null = null;
  for (const [i, match] of matches.entries()) {
    const at = match.index ?? 0;
    if (negated.has(at)) continue;
    const previous = matches[i - 1];
    const from = previous ? (previous.index ?? 0) + previous[0].length : 0;
    if (!addressedAt(normalized, from, at)) continue;
    if (TIER_AS_NAME.test(normalized.slice(at + match[0].length, at + match[0].length + 40))) continue;
    const tier = match[1]?.toLowerCase() as Tier | undefined;
    if (tier !== undefined && offered.includes(tier)) named = tier;
  }
  return named;
}

/**
 * What may stand ahead of the verb, between the start of its clause and the
 * verb, for the phrase to be said to the model. Measured against a labelled
 * set of prompts (tests/fixtures/override-corpus.ts): refusing only what
 * looks like talk (a deny-list) let through prose with any subject not
 * listed ("anyone can use opus", "they want to use opus", "the job will
 * switch to haiku"), so this lists what a request opens with instead —
 * softeners, acknowledgements, scope ("for the migration", "this time"),
 * and the ways of asking — and anything else is talk about a tier. The cost
 * of a miss is a turn left to the router; of a false match, a forced switch with no
 * checks, which is the one to avoid.
 */
const OPENER = new RegExp(
  "^(?:" +
    [
      // Softeners and acknowledgements.
      "please|pls|plz|pleae|kindly|pretty please|just|now|then|so|ok|okay|kk|cool|oh|hey|hi|yes|yeah|yep|yup|sure|hmm+|um+|well|again",
      "maybe|perhaps|actually|instead|also|and|but|or|rather|here|claude|nope|no|alright|right",
      "fine|anyway|honestly|really|definitely|ideally|tbh|always|only|probably|better",
      // Addressing the model by name: `@claude`.
      "@[\\w-]+",
      // Scope.
      // One word after "for the": a second is the clause's own subject
      // ("for these tasks people use haiku" is talk).
      "this time|for this one|for this|for now|from now on|going forward|for the rest of (?:the|this) [\\w-]+|for (?:the|this|that|these|those|each|every|all) [\\w-]+",
      // Asking.
      "let'?s|let us|let me|go ahead and|i want you to|i want to|we want to|i'?d like (?:you )?to|i would like (?:you )?to",
      "i need you to|we need to|you need to|i'?d rather you|i would rather you|i'?d prefer (?:(?:that |if )?you)?|i think (?:you|we) should",
      "you should|u should|we should|you can|you may|you could|can you|can u|could you|would you|will you|can we|could we|shall we",
      "feel free to|you'?re free to|make sure (?:to|you)|remember to|be sure to|try to|time to|it'?s time to",
      "(?:please )?don'?t hesitate to|i'?m going to ask you to|i'?m asking you to|i said(?: to)?|wouldn'?t hurt to",
      "you might as well|might as well|you might want to",
      // Tag questions that ask for it.
      "why not|why don'?t you|can'?t you|won'?t you|couldn'?t you|wouldn'?t you",
    ].join("|") +
    ")(?: |$)",
);

/** A list marker opening the clause: `-`, `*`, `+`, `•`, `- [ ]`, `1.`, `1)`, `(1)`, `a)`. */
const BULLET = /^(?:[-*+•](?:\s*\[[ x]?\])?|\[[ x]?\]|\(?(?:\d+|[a-z])[.)])\s*/;

/** A clause break: sentence ends, commas, dashes, ellipses, a new line, a joining and/then/but. */
const CLAUSE_BREAK = /[.!?,;:\n—–…]|\s-\s|\s(?:and|then|but)\s/gi;

/**
 * Whether the verb at `at` asks the model to run on the tier: the text from
 * the last clause break (or the end of the previous route phrase, `from`) up
 * to the verb is nothing but `OPENER`s.
 */
function addressedAt(text: string, from: number, at: number): boolean {
  let start = from;
  for (const brk of text.slice(from, at).matchAll(CLAUSE_BREAK))
    start = from + (brk.index ?? 0) + brk[0].length;
  // A clause under a condition describes what happens then, not what to do
  // now: "if it runs long, switch to opus", "otherwise use opus".
  let sentence = from;
  for (const brk of text.slice(from, start).matchAll(/[.!?\n]/g)) sentence = from + (brk.index ?? 0) + 1;
  // Any clause of the sentence so far: "Add a fallback: if it times out, …".
  for (const part of text.slice(sentence, start).toLowerCase().split(/[,;:—–]|\s-\s/)) {
    const clause = part.trim().replace(BULLET, "");
    if (CONDITION.test(clause) && !POLITE_CONDITION.test(clause) && !SET_PHRASE.test(clause))
      return false;
  }
  let lead = text.slice(start, at).trim().toLowerCase().replace(/\s+/g, " ").replace(BULLET, "");
  for (let guard = 0; lead !== "" && guard < 12; guard++) {
    const m = lead.match(OPENER);
    if (m === null) return false;
    lead = lead.slice(m[0].length).trimStart();
  }
  return lead === "";
}

/** A clause that sets a condition, ahead of the one naming the tier. */
const CONDITION = /^(?:if|when|whenever|unless|once|until|in case|otherwise|else)\b/;

/** Set phrases that are not conditions on anything: "once again", "if needed". */
const SET_PHRASE =
  /^(?:once (?:again|more)|if (?:so|not)|(?:if|when) in doubt|if that'?s the case|whenever|until the end of (?:this|the) (?:session|conversation|task|chat)|if so|if (?:needed|necessary|possible|required|appropriate|applicable)|when(?:ever)? (?:done|ready|finished|possible)|until further notice|if (?:that|this|it)(?:'?s| is)? (?:ok|okay|fine|alright|all right|not too much trouble)(?: with \w+)?)\s*(?:then)?\s*$/;

/**
 * A condition that is only manners, or the person's say-so, not a state of
 * things: "if you can", "if you want", "whenever you're ready", "unless you
 * disagree", "until I say otherwise". A listed phrase and nothing more: "if
 * you get a 429" or "if my repo is large" describes behaviour.
 */
const POLITE_CONDITION = new RegExp(
  "^(?:if|when|whenever|unless|until)\\s+(?:" +
    [
      "(?:you|u|ya)\\s+(?:can|could|would|will|may|might|want(?: to)?|like|wish|prefer|please|must|disagree|object|agree|think so|think otherwise|see fit|are able|are ready|are free|are willing|feel like it|don'?t mind|do not mind|wouldn'?t mind|would not mind|could please|would please|get (?:a|the) chance|have (?:a )?(?:sec|second|moment|minute|chance|time)|have a better idea|think (?:it'?s|it is) (?:needed|necessary|worth it|best|better|wise))",
      "you'?d (?:like|prefer|be so kind|rather|be willing|not mind)",
      "you'?re (?:ready|able|free|ok|okay|happy|willing|up for it|good)(?: with (?:it|that|this))?",
      "you are (?:ok|okay|happy|fine|good) with (?:it|that|this)",
      "i (?:say|tell you) (?:otherwise|so|to stop)",
      "i (?:change my mind|change it|switch (?:it )?back)",
      "it'?s all the same to you",
      // Acceptable to the model, not an outcome: "if it works" alone is one.
      "(?:that|it|this) works for you",
      "possible",
      "(?:that|it)(?:'?s| is) (?:ok|okay|fine|alright|all right|not too much(?: trouble)?)(?: with you)?",
    ].join("|") +
    ")\\s*(?:then)?\\s*$",
);

/**
 * Words after the tier that make it a name for something else: "use sonnet
 * pricing" is about a price table, "use haiku ids in the test" about ids.
 */
const TIER_AS_NAME =
  /^[ \t]+(?:pricing|prices?|rates?|ids?|names?|constants?|strings?|labels?|values?|entr(?:y|ies)|fields?|columns?|tables?|fixtures?|mocks?|stubs?|numbers?|figures?|tokens?|limits?|costs?|windows?)\b/i;

/** True when the gap is only light bridge words and no clause break. */
function proximityOk(gap: string): boolean {
  if (/[.!?,;:—–…]/.test(gap)) return false;
  return NEGATION_BRIDGE.test(gap);
}

/**
 * The route phrases a negation binds: each negation binds the first run-on
 * (or sink) attached after it, and only that one. Discourse ("Stop what
 * you're doing and use opus") and tags ("why don't you use opus") do not
 * bind. Worked out once per prompt, in one pass over the negations with the
 * sinks found once: re-finding every sink for every phrase and negation made
 * a long prompt cubic (a 20k-character one took a minute).
 */
function negatedAt(text: string, matches: readonly RegExpMatchArray[]): Set<number> {
  const at = (m: RegExpMatchArray) => m.index ?? -1;
  const sorted = (xs: number[]) => [...new Set(xs.filter((i) => i >= 0))].sort((a, b) => a - b);
  const sinks = sorted([...matches.map(at), ...[...text.matchAll(USING_SINK)].map(at)]);
  const withBare = sorted([...sinks, ...[...text.matchAll(BARE_TIER_SINK)].map(at)]);
  // The first position in `xs` at or after `from`.
  const firstFrom = (xs: readonly number[], from: number) => {
    let lo = 0;
    let hi = xs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    return xs[lo];
  };
  const bound = new Set<number>();
  for (const neg of text.matchAll(OVERRIDE_NEGATION_AT)) {
    const negEnd = (neg.index ?? 0) + neg[0].length;
    const negWord = neg[0].toLowerCase().replace(/\s+/g, " ");
    const sink = firstFrom(negWord === "avoid" || negWord === "stop" ? withBare : sinks, negEnd);
    if (sink !== undefined && proximityOk(text.slice(negEnd, sink))) bound.add(sink);
  }
  return bound;
}

/**
 * A decision for the tier a prompt or a spawn names. One that is not offered,
 * Fable on Pro, asks for the heaviest work there is: it gets the heaviest tier
 * that is. Medium effort, as the router was not asked, or not about this.
 */
export function forcedDecision(named: Tier, offered: readonly Tier[] = TIERS): Decision {
  const tier = offered.includes(named) ? named : offered.at(-1)!;
  return { tier, model: MODEL_OF[tier], effort: "medium", forced: true, ...(tier !== named ? { unpaid: named } : {}) };
}

/**
 * The most effort each tier may be asked for, xhigh on every tier by
 * default — matching the engine's own default — and adjustable per session
 * with `JEV_ROUTER_CEILING` or `/jev ceiling`. One effort per tier is the
 * whole policy: what the router asks for above it is capped to it, and
 * `cappedEffort` keeps what it wanted so the route line can say so.
 */
export type Ceiling = Record<Tier, Effort>;

export const DEFAULT_CEILING: Effort = "xhigh";

/** Ladder position of an effort, low to high. */
function effortRank(effort: Effort): number {
  return EFFORTS.indexOf(effort);
}

/** An effort by name, or null. `off` and `none` mean no cap, which is max. */
export function effortNamed(raw: string): Effort | null {
  const name = raw.trim().toLowerCase();
  if (name === "off" || name === "none") return "max";
  return (EFFORTS as string[]).includes(name) ? (name as Effort) : null;
}

/** The same ceiling on every tier. */
export function ceilingAt(effort: Effort): Ceiling {
  return { haiku: effort, sonnet: effort, opus: effort, fable: effort };
}

/**
 * Reads `JEV_ROUTER_CEILING`: one effort for every tier (`xhigh`), or a
 * comma list of `tier:effort` pairs for some (`fable:xhigh,opus:high`) with
 * the rest at the default. Anything unreadable is ignored, so a typo leaves
 * the default in place rather than opening the ceiling.
 */
export function ceilingOf(raw: string | undefined): Ceiling {
  const ceiling = ceilingAt(DEFAULT_CEILING);
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return ceiling;
  const whole = effortNamed(text);
  if (whole !== null) return ceilingAt(whole);
  // Commas, semicolons or spaces between the parts, as JEV_ROUTER_EXCLUDE.
  // Spaces around a colon folded by splitting, not `\s*:\s*`, which
  // rescanned a long run of spaces from every position.
  const joined = text
    .split(":")
    .map((s) => s.trim())
    .join(":");
  for (const part of joined.split(/[\s,;]+/)) {
    const [tierName, effortName] = part.split(":").map((s) => s.trim());
    if (tierName === undefined || effortName === undefined) continue;
    const effort = effortNamed(effortName);
    if (effort === null || !(TIERS as string[]).includes(tierName)) continue;
    ceiling[tierName as Tier] = effort;
  }
  return ceiling;
}

/** A copy of `ceiling` with `effort` set on `tiers`, or on every tier. */
export function withCeiling(
  ceiling: Ceiling,
  effort: Effort,
  tiers: readonly Tier[] = TIERS,
): Ceiling {
  const next = { ...ceiling };
  for (const tier of tiers) next[tier] = effort;
  return next;
}

/** Caps a decision's effort at its tier's ceiling, keeping what was asked for. */
export function capTo(decision: Decision, ceiling: Ceiling): Decision {
  const cap = ceiling[decision.tier];
  if (effortRank(decision.effort) <= effortRank(cap)) return decision;
  return { ...decision, effort: cap, cappedEffort: decision.effort };
}

/**
 * What the engine runs on the first request of a conversation when asked
 * for an effort it does not honour there. Measured 2026-09-23 on Claude
 * Code 2.1.280, by the transcript's `perTurnEffort`: Fable 5.1 runs
 * `medium` as `high` on the first turn of a session (five of five), and
 * honours it from the second turn on (three of three); `low` and `high` go
 * through on every turn, and Opus 5.5 honours all five. The router sends
 * what will run, so the route line does not claim an effort the engine did
 * not use. The cost is the same either way. Remove an entry once the engine
 * honours it, and the request goes back to what was asked for.
 */
export const FIRST_TURN_EFFORT: Partial<
  Record<Tier, Partial<Record<Effort, Effort>>>
> = {
  fable: { medium: "high" },
};

/**
 * The decision as the engine will run it on a conversation's first turn,
 * with what was asked kept in `askedEffort` so the next turn, where the
 * engine honours it, starts from that and not the quirk.
 */
export function firstTurnEffort(decision: Decision): Decision {
  const ran = FIRST_TURN_EFFORT[decision.tier]?.[decision.effort];
  if (ran === undefined) return decision;
  return { ...decision, effort: ran, askedEffort: decision.effort };
}

/** The decision as it was asked for, for the turns that hold to or continue it. */
export function asAsked(decision: Decision): Decision {
  if (decision.askedEffort === undefined) return decision;
  const { askedEffort, ...rest } = decision;
  return { ...rest, effort: askedEffort };
}

/**
 * The most an upgrade may cost this turn over staying, in dollars. Writing a
 * large context to a dearer tier's cache is the one cost the router does
 * not see: opus to fable at 250k is about $5 before any output. At $1
 * and a typical turn, an upgrade goes through up to about 48k of context
 * from opus to fable, 126k from sonnet to opus, 254k from haiku to sonnet.
 */
export const UPGRADE_MAX_USD = 1;

/**
 * `JEV_ROUTER_UPGRADE_MAX`: dollars an upgrade may cost over staying, or
 * `off` for no limit. Anything else is the default.
 */
export function upgradeMaxOf(raw: string | undefined): number | null {
  const v = (raw ?? "").trim().toLowerCase().replace(/^\$/, "");
  if (v === "off" || v === "none") return null;
  // Plain dollars only: `-1` or `0x10` is a mistake, not a limit.
  if (!PLAIN_DECIMAL.test(v)) return UPGRADE_MAX_USD;
  return Number(v);
}

/**
 * `JEV_ROUTER_PRICE_CHECK`: the downgrade and upgrade price checks, on
 * unless `0`, `false`, `no`, `off` or `none`.
 */
export function priceCheckOf(raw: string | undefined): boolean {
  return !flagOff(raw);
}
