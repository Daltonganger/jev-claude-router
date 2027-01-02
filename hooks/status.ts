/**
 * What `/jev` prints, the line at the top of a reply, and the summary under
 * it. `/jev` is the router's only guaranteed-visible surface: a command's
 * output row draws on every surface, where a footer label may not, so
 * anything you need to be sure of belongs here.
 *
 * Everything shown to the person is in short plain words: `kept fable:
 * haiku costs $4.41 vs $0.13`, not `held:haiku·$4.41>$0.125`.
 */

import type { Asked, Router } from "./router.ts";
import {
  capTo,
  ceilingAt,
  decisionOf,
  effortNamed,
  EFFORTS,
  forcedDecision,
  MODEL_OF,
  offeredTiers,
  planExcludes,
  priceHold,
  TIERS,
  withCeiling,
  withinWindow,
  type Ceiling,
  type Decision,
  type Plan,
  type Tier,
} from "./policy.ts";
import {
  breakEvenTokens,
  fitsWindow,
  isDowngrade,
  PRICE,
  priceOfModel,
  sameModelAs,
  switchVerdict,
  upgradeVerdict,
  usageCost,
  usd,
  type SwitchVerdict,
  type Ttl,
} from "./pricing.ts";

/**
 * What the API said a turn cost, and which model it says answered. The
 * shape of the engine's `TurnUsage`, spelled out here so this file stays
 * free of engine types and runs under plain `node`.
 */
export type Usage = {
  /** The model that answered, by the id the API reports. */
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

/**
 * One turn's outcome, kept for the status report. `usage` arrives after the
 * decision, from the `stop` chunk of each step, so it is filled in later and
 * is absent for a turn still running or one whose response never came.
 */
export type Attempt = {
  prompt: string;
  ms: number;
  usage?: Usage;
  /** Dollars for `usage` at list price, or absent for a model without one. */
  cost?: number;
  /**
   * What started the turn, when it was not the person typing a task. Absent
   * for a typed prompt. `notify`: the main loop woke because a background
   * task finished, and the engine's `<task-notification>` was the turn's
   * text. `agent`: a subagent's own loop, which no `turn.start` announces;
   * its model was settled at `agent.spawn`, and its steps carry that. Without
   * this, one prompt that spawned three reviewers read as one reply that
   * changed model three times. `nudge`: the engine's own "say what you are
   * doing, then continue", which runs on the previous turn's decision and is
   * announced nowhere but here.
   */
  kind?: "notify" | "agent" | "nudge";
  /**
   * Carried on from an earlier turn's decision without asking the router: the
   * engine's nudge, a task's notification, or a turn the router did not answer.
   */
  continued?: true;
  /** For `kind: 'agent'`: which subagent, as `$.agent.list()` describes it. */
  agent?: AgentTag;
} & ({ decision: Decision } | { skipped: string });

/**
 * Which subagent a turn ran in. `type` is the definition (`general-purpose`,
 * `Explore`); `label` its row's description (`Review library-sync cluster`),
 * or the id when the list has no row for it yet, in which case `type` is
 * absent too.
 */
export type AgentTag = {
  type?: string;
  label: string;
};

/** `score 2.10 code · mobius-1`: what decided the turn. Empty when the router was not asked or had no answer. */
function scoreOf(d: Decision): string {
  if (d.score === undefined) return "";
  return d.decider ? `${shortScoreOf(d)} · ${plain(d.decider)}` : shortScoreOf(d);
}

/** The score alone, for the summary: the line above the reply already names who gave it. */
function shortScoreOf(d: Decision): string {
  return d.score === undefined ? "" : `score ${d.score.toFixed(2)}${d.domain ? ` ${plain(d.domain)}` : ""}`;
}

/**
 * Why a turn did not simply run on the level its score falls in, in plain
 * words: kept where it was by the router, or here for its price or its
 * length, forced to a tier the prompt named, capped at the ceiling, or sent
 * the effort a first request runs. Empty when it ran as asked.
 */
export function reasonsOf(attempt: Attempt): string[] {
  if (!("decision" in attempt)) return [];
  const d = attempt.decision;
  const out: string[] = [];
  if (d.held !== undefined) {
    // Same rung, different model: a session model off the ladder.
    const wanted =
      d.heldModel !== undefined && d.held === d.tier ? plain(d.heldModel) : d.held;
    const kept = d.held === d.tier ? plain(d.model) : d.tier;
    out.push(
      d.heldWindow !== undefined
        ? `kept ${kept}: too long for ${wanted} (${kOf(d.heldWindow)})`
        : d.heldCost !== undefined
          ? `kept ${kept}: ${wanted} costs ${usd(d.heldCost.go)} vs ${usd(d.heldCost.stay)}` +
            (d.heldCost.limit !== undefined
              ? `, over the ${usd(d.heldCost.limit)} limit`
              : "")
          : `kept ${kept}`,
    );
  } else if (d.stayed !== undefined) out.push(`stayed on ${d.tier}: ${words(d.stayed)}`);
  if (d.failed !== undefined) out.push(`no score: ${words(d.failed)}`);
  if (d.outgrew !== undefined)
    out.push(
      `${d.outgrew} too long, moved up only to ${d.tier}` +
        (d.wanted !== undefined && d.wanted !== d.tier ? ` (wanted ${d.wanted})` : ""),
    );
  if (d.forced) out.push(pickOf(d));
  // The ceiling, and the engine running the capped effort higher on a
  // conversation's first request, read as one fact: what was wanted, what
  // the ceiling allowed, what actually ran. A first request that ran what
  // was wanted anyway was not capped in any way that matters.
  const capped = d.cappedEffort !== undefined && d.cappedEffort !== d.effort;
  if (capped && d.askedEffort !== undefined)
    out.push(
      `capped ${d.cappedEffort}→${d.askedEffort}; 1st request runs it as ${d.effort}`,
    );
  else if (capped) out.push(`capped from ${d.cappedEffort}`);
  else if (d.askedEffort !== undefined)
    out.push(`1st request runs ${d.askedEffort} as ${d.effort}`);
  return out;
}

/**
 * The cheapest tier above `from`, up to `to`, that takes `contextTokens`:
 * where a turn goes when what it would run on is too small. `strictlyAbove`
 * false lets `from` itself count. Null when none fits.
 */
function stepUp(
  from: Tier,
  to: Tier,
  offered: readonly Tier[],
  contextTokens: number,
  strictlyAbove = true,
): Tier | null {
  const lo = TIERS.indexOf(from);
  const hi = TIERS.indexOf(to);
  return (
    TIERS.find(
      (t, i) =>
        (strictlyAbove ? i > lo : i >= lo) &&
        i <= hi &&
        offered.includes(t) &&
        fitsWindow(t, contextTokens),
    ) ?? null
  );
}

/**
 * How a named tier reads: `your pick` when the turn runs on it, `you picked
 * haiku` when it did not fit and the turn ran elsewhere (kept on the running
 * tier, or stepped up), so the tier shown is never called the person's pick
 * when it was not.
 */
function pickOf(d: Decision): string {
  if (d.unpaid !== undefined) return `you picked ${d.unpaid}, not in your plan`;
  const named = d.held ?? d.wanted ?? d.outgrew ?? d.tier;
  return named === d.tier ? "your pick" : `you picked ${named}`;
}

/** The tier a step-up says was too long: the running one if it was, else the router's pick. */
function outgrownOf(running: Decision | null, decision: Decision, contextTokens: number): Tier {
  return running !== null && !fitsWindow(running.tier, contextTokens) ? running.tier : decision.tier;
}

/**
 * A name from outside the plugin (an agent's type, a model id) as plain
 * words for the route line, the summary's fence and `/jev`: no backticks or
 * newlines to close the fence or start a heading, and not too long.
 */
export function plain(text: string): string {
  // Only what can close the fence or open a tag: inside a fence and on one
  // line, `#`, `|`, `_` and `[1m]` are plain text and stay.
  const flat = oneLine(String(text).replace(/\t/g, " ")).replace(/[`<>]/g, "");
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
}

/** What started a turn nobody typed, in plain words; null for a typed prompt. */
export function originOf(
  attempt: Pick<Attempt, "kind" | "agent">,
): string | null {
  if (attempt.kind === "notify") return "task finished";
  if (attempt.kind === "nudge") return "continuing";
  if (attempt.kind === "agent")
    return attempt.agent?.type ? `${plain(attempt.agent.type)} agent` : "agent";
  return null;
}

/**
 * A turn that is a task's notification: it opens with the envelope, an
 * element after the tag (prose that opens with the tag is a prompt).
 */
const NOTIFICATION = { test: (text: string) => opensWithEnvelope(text) };
/**
 * A tag's text, found by hand: the lazy pattern it replaces rescanned to the
 * end from every opening tag, quadratic on a run of openings with no close.
 */
const tagOf = (text: string, tag: string): string | undefined => {
  const open = text.indexOf(`<${tag}>`);
  if (open === -1) return undefined;
  const from = open + tag.length + 2;
  const close = text.indexOf(`</${tag}>`, from);
  return close === -1 ? undefined : text.slice(from, close).trim();
};

/**
 * Reads the engine's task notification, when the turn's text is one: what
 * the row should say instead of the XML envelope.
 */
export function notificationOf(text: string): string | null {
  if (!NOTIFICATION.test(text)) return null;
  // Read before the result, as what the router is sent is: a result can quote a
  // summary or a task id of its own.
  const head = text.split(/<result\b/i)[0]!;
  return plain(tagOf(head, "summary") ?? `task ${tagOf(head, "task-id") ?? "?"}`);
}

/**
 * What the router is told about a notification turn: the task's one-line summary,
 * and any text typed before the envelope, never the task's result, which
 * can quote whatever the agent read.
 */
export function notificationStateOf(text: string): string {
  // Only what cannot be a result: the text before the notification, and
  // its summary, read before its result starts. Nothing after the result's
  // opening is sent: a result can quote a whole envelope,
  // `</task-notification>` and all (an agent reading this very code), so
  // nothing after it can be told from the result. A turn that is a
  // notification is cut at its opening tag, whatever shape the rest has.
  const at = NOTIFICATION.test(text) ? text.search(/<task-notification\b/i) : envelopeAt(text);
  if (at === -1) return text.trim();
  const before = text.slice(0, at).trim();
  const head = text.slice(at).split(/<result\b/i)[0]!;
  const summary = plain(tagOf(head, "summary") ?? `task ${tagOf(head, "task-id") ?? "?"}`);
  return [before, summary].filter((p) => p !== "").join("\n");
}

/**
 * A notification's envelope, not a mention of the tag: an element follows
 * the opening tag (the engine's fields, in any order, or a comment).
 */
const TAG = "<task-notification";

/**
 * Whether an envelope opens at `at`: the tag (attributes of any length, on
 * one line), then an element or a comment. By hand, with the next `>` and
 * newline found once and reused: a pattern either rescanned a long line
 * of unclosed openings from each one, or, bounded, missed a tag with long
 * attributes and let its result through.
 */
function envelopeOpensAt(
  text: string,
  at: number,
  next: { gt: number; nl: number; seen?: number; ok?: boolean },
): boolean {
  const after = text.charCodeAt(at + TAG.length);
  if (after === after && /\w/.test(String.fromCharCode(after))) return false;
  if (next.gt !== -1 && next.gt < at) next.gt = text.indexOf(">", at);
  if (next.nl !== -1 && next.nl < at) next.nl = text.indexOf("\n", at);
  if (next.gt === -1 || (next.nl !== -1 && next.nl < next.gt)) return false;
  // Openings that share a `>` share what follows it: read once.
  if (next.seen === next.gt) return next.ok!;
  next.seen = next.gt;
  next.ok = elementAfter(text, next.gt + 1);
  return next.ok;
}

/** Whether an element or a comment opens at `i`, after blank space. */
function elementAfter(text: string, i: number): boolean {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  if (text[i] !== "<") return false;
  if (text.startsWith("!--", i + 1)) return true;
  let j = i + 1;
  if (!/[a-z]/i.test(text[j] ?? "")) return false;
  while (j < text.length && /[\w-]/.test(text[j]!)) j++;
  return j < text.length && /[\s/>]/.test(text[j]!);
}

/** Where the first envelope in `text` opens, or -1. Linear. */
function firstEnvelope(text: string): number {
  // Found in `text` itself: lowercasing it first can change its length
  // ("İ" becomes two characters) and so every position after it. ASCII
  // case only, as the pattern's `i` without `u` folds (no Kelvin sign).
  const next = { gt: text.indexOf(">"), nl: text.indexOf("\n") };
  for (const m of text.matchAll(/<task-notification/gi)) if (envelopeOpensAt(text, m.index!, next)) return m.index!;
  return -1;
}

/** Whether `text` opens (after blank space) with an envelope. */
function opensWithEnvelope(text: string): boolean {
  const at = text.search(/\S/);
  if (at === -1 || !/^<task-notification/i.test(text.slice(at, at + TAG.length))) return false;
  return envelopeOpensAt(text, at, { gt: text.indexOf(">", at), nl: text.indexOf("\n", at) });
}

/**
 * Where a notification starts in text the person typed, or -1: the first
 * envelope, wherever it is and whatever quotes it. Nothing after it is
 * trusted, since a task's result can quote anything — fences, closing
 * tags, pastes — and whatever follows the envelope (a trailer, queued
 * prompts) cannot be told from the result. Decided for privacy over
 * routing: a prompt that quotes an example envelope has what follows the
 * quote left out of what is graded (the model still gets all of it).
 */
function envelopeAt(text: string): number {
  return firstEnvelope(text);
}

/** Whether `text` carries a task's notification anywhere, typed text before it or not. */
export function hasNotification(text: string): boolean {
  return envelopeAt(text) !== -1;
}

/** The task a notification is about: the agent's id, as `$.agent.list()` names it. */
export function notificationTaskOf(text: string): string | null {
  if (!NOTIFICATION.test(text)) return null;
  return tagOf(text.split(/<result\b/i)[0]!, "task-id") ?? null;
}

/**
 * Folds one step's usage into its turn: counts sum, the model is the last
 * step's, as the engine defines a turn's usage, and the dollars are re-priced
 * from the sum. Mutates, because the same object sits in the history and in
 * the by-turn lookup. Returns this one step's own cost (0 when it cannot be
 * priced), for the caller's running session total — which must count every
 * step's real cost regardless of whether the *row's* total stays presentable
 * (see below).
 *
 * `attempt.cost` is the row's own field, for display, and is deliberately
 * `undefined` — not "however much we could price" — the moment any one of
 * the turn's steps cannot be priced (a synthetic or unknown model): a partial
 * dollar figure with a $ sign in front of it reads as the whole turn's cost,
 * which it is not. That is a display choice; it must not double as the
 * accounting for money actually spent. An earlier version conflated the two
 * by having the caller diff `attempt.cost` before and after this call: the
 * moment `attempt.cost` was cleared (this step or an earlier one lacked a
 * price), the diff went negative and silently subtracted a step already
 * billed, or if the *first* step was unpriced, `attempt.cost` stayed
 * `undefined` forever and every later step's real cost added `0 - 0` —
 * missing the whole turn from the session total.
 */
export function addUsage(
  attempt: Attempt,
  usage: Usage,
  ttl: Ttl = "1h",
): number {
  const prior = attempt.usage;
  attempt.usage = {
    model: usage.model,
    input_tokens: (prior?.input_tokens ?? 0) + usage.input_tokens,
    output_tokens: (prior?.output_tokens ?? 0) + usage.output_tokens,
    cache_read_input_tokens:
      (prior?.cache_read_input_tokens ?? 0) + usage.cache_read_input_tokens,
    cache_creation_input_tokens:
      (prior?.cache_creation_input_tokens ?? 0) +
      usage.cache_creation_input_tokens,
  };
  // Each step at the model that answered it: a turn whose steps ran on
  // different models (a fallback) is not priced wholly at the last one's.
  const step = usageCost(usage.model, usage, ttl);
  if (step === null || (prior !== undefined && attempt.cost === undefined))
    delete attempt.cost;
  else attempt.cost = (attempt.cost ?? 0) + step;
  return step ?? 0;
}

/**
 * How much of what the turn's requests carried was read from cache, 0 to 1.
 * Everything carried is uncached input plus cache reads plus cache writes;
 * this is the cost-relevant measure, since reads bill at a tenth.
 */
export function cacheRatio(usage: Usage): number {
  const carried = carriedOf(usage);
  return carried === 0 ? 0 : usage.cache_read_input_tokens / carried;
}

/** What the last turn carried into the model: the context size, in tokens. */
export function carriedOf(usage: Usage): number {
  return (
    usage.input_tokens +
    usage.cache_read_input_tokens +
    usage.cache_creation_input_tokens
  );
}

/** No usage count past this: ten times the largest window. */
const MAX_COUNT = 10_000_000;

/**
 * A usage record with every count a number. The API omits the cache fields
 * on some paths; summed unchecked they made NaN of the turn's cost, the
 * session's `spent` and the context every price hold reads.
 */
export function normalUsage(usage: {
  model?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
}): Usage {
  // A count the API could never mean (negative, NaN) is none: a negative
  // one would make a cost negative and the snapshot unloadable.
  // One larger than any window could carry is capped, so a cost or a
  // snapshot cannot overflow to Infinity (saved as null, the snapshot lost).
  const n = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, MAX_COUNT) : 0;
  return {
    model: typeof usage.model === "string" ? usage.model : "",
    input_tokens: n(usage.input_tokens),
    output_tokens: n(usage.output_tokens),
    cache_read_input_tokens: n(usage.cache_read_input_tokens),
    cache_creation_input_tokens: n(usage.cache_creation_input_tokens),
  };
}

/**
 * How much of a prompt is kept in the history. Only its opening is shown,
 * and a session of long pastes kept whole outran the store's size cap, so
 * nothing saved.
 */
export const PROMPT_KEPT = 400;
export const kept = (text: string) => {
  // Kept in the history and the store: a task's result, typed ahead of or
  // not, is no more kept than it is sent to the router.
  const own = NOTIFICATION.test(text) || hasNotification(text) ? notificationStateOf(text) : text;
  return own.length > PROMPT_KEPT ? own.slice(0, PROMPT_KEPT) : own;
};

export type Status = {
  enabled: boolean;
  /** The resumed session's cache expired and nothing has written it since. */
  cold: boolean;
  surface: string | null;
  router: Router;
  plan: Plan;
  /** The last day of an offer that opens every tier on this plan, if one runs. */
  offer: string | null;
  /** The tiers that can be chosen. */
  offered: readonly Tier[];
  /** The price checks, and the most an upgrade may cost over staying (null for no limit). */
  price: boolean;
  upgradeMax: number | null;
  /** The most effort each tier may be asked for. */
  ceiling: Ceiling;
  /** Which prompt cache the session writes; the price of a switch depends on it. */
  ttl: Ttl;
  /** The context size the next turn would carry, or null before the first reply. */
  contextTokens: number | null;
  /** The main loop's model as `/model` shows it, or null when unknown. */
  sessionModel: string | null;
  /** What the main loop is running on, as the router last saw it; null when nothing yet. */
  running: Decision | null;
  announce: boolean;
  /** How announcements are currently delivered (e.g. AssistantMessage, ui.log fallback, inline). */
  announceDetail?: string;
  attempts: readonly Attempt[];
  /** Dollars across every turn the router saw this session, at list price. */
  spent: number;
};

/**
 * What a switch is priced against: the context the turn carries, the output
 * it is likely to produce (the last turn's, or a typical one), and which
 * cache the session writes.
 */
type Economics = {
  contextTokens: number;
  outputTokens: number;
  ttl: Ttl;
  /** The running model's cache has expired (a resume after the TTL): staying is a write too. */
  cold?: boolean;
};

/**
 * What settles a main-loop turn beyond the router's answer. `running` is what
 * the last turn ran on; `forced` a tier the prompt itself named, for which the
 * router is not asked; `ceiling` the most effort each tier may be asked for;
 * `economics` what a switch is priced against, absent when nothing is known
 * about the context yet.
 */
type Hold = {
  running: Decision | null;
  forced?: Tier | null;
  ceiling?: Ceiling;
  economics?: Economics;
  /** The downgrade and upgrade price checks; absent reads as off. */
  price?: boolean;
  /** The most an upgrade may cost over staying; null or absent for no limit. */
  upgradeMax?: number | null;
};

/** A typical turn's output when the session has not produced one yet. */
export const TYPICAL_OUTPUT_TOKENS = 1500;

/**
 * One turn's outcome from the router's answer, so the ways a turn can fail to
 * route all land in one place and all get announced the same way.
 *
 * This is the only place a main-loop decision is settled: the route the
 * engine applies and the line /jev shows are the same object, so the two
 * cannot disagree. The order is the policy: the tier the prompt or the router
 * names, whether that tier can take a prompt this long, what the switch costs,
 * then the tier's effort ceiling.
 */
export function attemptOf(text: string, asked: Asked, offered: readonly Tier[], hold: Hold = { running: null }): Attempt {
  const { running, economics, forced = null, ceiling = ceilingAt("max") } = hold;
  const summary = notificationOf(text);
  const head = {
    ms: asked.ms,
    ...(summary === null ? { prompt: kept(text) } : { prompt: kept(summary), kind: "notify" as const }),
  };

  if (!asked.ok && forced === null) {
    // No answer: stay on the tier already running rather than drop to the
    // session model, which could be a cold cache and a switch back afterwards.
    // Only on a tier something chose: a placeholder is the session model.
    if (running !== null && running.session === undefined) {
      const stay = continuationOf(text, running, ceiling, economics?.contextTokens ?? null, offered);
      if ("decision" in stay) return { ...head, decision: { ...stay.decision, failed: asked.reason } };
    }
    return { ...head, skipped: asked.reason };
  }

  const picked = forced !== null ? forcedDecision(forced, offered) : decisionOf((asked as Asked & { ok: true }).answer, running);
  let decision = picked;
  if (economics !== undefined) {
    // First of all, can the tier take a prompt this long? A turn carrying more
    // than its window is refused by the API, forced or not.
    const fits = withinWindow(picked, running, economics.contextTokens, offered);
    if (fits === null) {
      // Neither the pick nor what is running takes a context this long. Rather
      // than leave the turn to whatever the session model is, go up only as
      // far as the context needs. With nothing known to be running, the
      // session model holds the warm cache, and staying there is cheaper than
      // a cold write anywhere.
      const step = running === null ? null : stepUp(picked.tier, TIERS.at(-1)!, offered, economics.contextTokens);
      if (step === null) return { ...head, skipped: `too long for ${picked.tier} (${kOf(economics.contextTokens)})` };
      const outgrew = outgrownOf(running, picked, economics.contextTokens);
      decision = {
        ...picked,
        tier: step,
        model: MODEL_OF[step],
        outgrew,
        ...(picked.tier !== outgrew ? { wanted: picked.tier } : {}),
      };
      return { ...head, decision: capTo(decision, ceiling) };
    }
    if (fits.heldWindow !== undefined) return { ...head, decision: capTo(fits, ceiling) };
  }

  if (hold.price === true && forced === null) {
    decision = priceHold(picked, running, verdictOf(picked, running, economics, hold.upgradeMax ?? null), offered);
    // A hold must fit too: holding to haiku past its window would send the
    // turn where the API refuses it. What held the move still stands, so it
    // goes up only as far as the context needs, not all the way to the pick,
    // which passed the check above.
    if (decision.held !== undefined && economics !== undefined && !fitsWindow(decision.tier, economics.contextTokens)) {
      const step = stepUp(decision.tier, picked.tier, offered, economics.contextTokens);
      decision =
        step === null || step === picked.tier
          ? picked
          : { ...picked, tier: step, model: MODEL_OF[step], outgrew: decision.tier, wanted: picked.tier };
    }
  }
  return { ...head, decision: capTo(decision, ceiling) };
}

/** What moving from `running` to `picked` costs against staying, or null when nothing is known to price. */
function verdictOf(picked: Decision, running: Decision | null, economics: Economics | undefined, upgradeMax: number | null): SwitchVerdict | null {
  if (running === null || economics === undefined) return null;
  const from = priceOfModel(running.model) ?? PRICE[running.tier];
  const { contextTokens, outputTokens, ttl, cold = false } = economics;
  // The same rung on a different model (a session on `claude-opus-5` that
  // stays on opus) is a switch to a cold cache too, and priced as a downgrade.
  if (running.tier === picked.tier || isDowngrade(running.tier, picked.tier))
    return switchVerdict(running.tier, picked.tier, contextTokens, outputTokens, ttl, from, cold);
  if (upgradeMax === null) return null;
  return upgradeVerdict(running.tier, picked.tier, contextTokens, outputTokens, upgradeMax, ttl, from, cold);
}

/**
 * A turn that carries on the work of the one before it (a task's notification,
 * the engine's nudge, or a prompt the router did not answer): that turn's
 * decision, as is. `held` and the like are dropped, since they described that
 * turn's choice. The ceiling is re-applied so a change mid-session still
 * binds. A tier that is not offered any more is nothing to continue.
 */
export function continuationOf(
  text: string,
  running: Decision,
  ceiling: Ceiling = ceilingAt("max"),
  contextTokens: number | null = null,
  offered: readonly Tier[] = TIERS,
): Attempt {
  const { tier, model, effort } = running;
  if (!offered.includes(tier)) return continuationSkipped(text);
  const head = { prompt: kept(text), ms: 0, continued: true as const };
  if (contextTokens === null || fitsWindow(tier, contextTokens)) return { ...head, decision: capTo({ tier, model, effort }, ceiling) };
  const step = stepUp(tier, TIERS.at(-1)!, offered, contextTokens);
  if (step === null) return { prompt: kept(text), ms: 0, skipped: `too long for ${tier} (${kOf(contextTokens)})` };
  return { ...head, decision: capTo({ tier: step, model: MODEL_OF[step], effort, outgrew: tier }, ceiling) };
}

/**
 * Such a turn with nothing to continue (the previous one was unrouted, or
 * routing was off): it stays on the session model. The router is not asked:
 * the text says nothing about the work.
 */
export function continuationSkipped(text: string): Attempt {
  return { prompt: kept(text), ms: 0, skipped: "nothing to continue" };
}

/**
 * A prompt that opens with `NOJEV`: the person asked for this turn not to be
 * routed. The router is not asked; the session model answers, and what was warm
 * before is not claimed to still be.
 */
export function routerBypassed(text: string): Attempt {
  return {
    prompt: kept(text),
    ms: 0,
    skipped: "you started with NOJEV, so the session model answers",
  };
}

/**
 * A spawned subagent's outcome from the router's answer to its task. Nothing
 * is held to: a subagent starts with an empty conversation, so there is no
 * cache to protect, and the tier named in the person's prompt was for the main
 * loop. `named` is a tier the spawn asked for that the plan does not cover.
 */
export function spawnAttemptOf(
  description: string,
  asked: Asked,
  agent: AgentTag,
  ceiling: Ceiling = ceilingAt("max"),
  named: Tier | null = null,
  offered: readonly Tier[] = TIERS,
): Attempt {
  const head = { prompt: kept(description), ms: asked.ms, kind: "agent" as const, agent };
  if (named !== null) {
    const decision = forcedDecision(named, offered);
    return { ...head, decision: capTo({ ...decision, effort: (asked.ok && asked.answer.effort) || decision.effort }, ceiling) };
  }
  // Without a score there is no reason to take it off the model it would have had.
  if (!asked.ok || asked.answer.failed !== null)
    return { ...head, skipped: asked.ok ? asked.answer.failed! : asked.reason };
  return { ...head, decision: capTo(decisionOf(asked.answer), ceiling) };
}

/** The last few turns, newest first, so the report stays one screen. */
export const HISTORY_LIMIT = 5;

function shorten(text: string, width = 44): string {
  // A prompt or an agent's description can carry a terminal's escape
  // sequences (a model wrote it): dropped, with every line break folded.
  const flat = text.replace(CONTROL, "").replace(/[\s\u0085\u2028\u2029]+/g, " ").trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

/** `opus-5-5` for `claude-opus-5-5-20260901`: the id without its prefix and date. */
function shortModel(model: string): string {
  // A usage record without a model id must not throw inside turn.step.
  if (typeof model !== "string" || model === "") return "unknown model";
  return plain(model.replace(/^claude-/, "").replace(/-\d{8}$/, ""));
}

function attemptLine(attempt: Attempt): string {
  const when = `${String(attempt.ms).padStart(4)}ms`;
  const origin = originOf(attempt);
  const what = `${origin ? `[${origin}] ` : ""}${shorten(attempt.prompt)}`;
  if ("skipped" in attempt) {
    // A subagent's row names the agent first, then why.
    return attempt.kind === "agent"
      ? `  ${when}  not routed — ${what} · ${words(attempt.skipped)}`
      : `  ${when}  not routed — ${words(attempt.skipped)}`;
  }
  const d = attempt.decision;
  const notes = [scoreOf(d), ...reasonsOf(attempt)].filter((n) => n !== "");
  return `  ${when}  ${d.tier}·${d.effort}  ${notes.join("; ")}  ${what}`;
}

/** Thousands rounded down, for a limit that must not be overstated: 4.1k, 45k. */
function kOfDown(n: number): string {
  const k = n / 1000;
  return k < 10 ? `${Math.floor(k * 10) / 10}k` : `${Math.floor(k)}k`;
}

/** Thousands or millions, rounded, for token counts: 130k, 2k, 3.3M. */
function kOf(n: number): string {
  const k = Math.round(n / 1000);
  // 999,500 rounds to a thousand k, which is a million.
  if (k >= 1000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${k}k`;
}

/**
 * `fable-5-1 ✓`: the model the API says answered, and whether it is the one
 * the router asked for (a dated id still counts). A different model is the
 * one case worth looking at: `sonnet-5 ⚠ asked opus-5-5`.
 */
function answeredBy(attempt: Attempt): string {
  const usage = attempt.usage!;
  const got = shortModel(usage.model);
  if (!("decision" in attempt)) return got;
  const asked = attempt.decision.model;
  return sameModel(asked, usage.model)
    ? `${got} ✓`
    : `${got} ⚠ asked ${shortModel(asked)}`;
}

/**
 * Whether the model the API reports is the one asked for: the same id, give
 * or take the engine's `[1m]` and a trailing date. `claude-opus-5-5` does not
 * confirm `claude-opus-5`, although one begins with the other.
 */
function sameModel(asked: string, got: unknown): boolean {
  // `[1m]`, a date, and a provider's spelling (`…@date`, `us.anthropic.…`)
  // all answer for the model asked.
  return typeof got === "string" && sameModelAs(asked, got);
}

/** `$0.50 · 47k in (49% cached) · 0k out`. */
function costPhrase(usage: Usage, cost: number | undefined): string {
  const parts = [];
  if (cost !== undefined) parts.push(usd(cost));
  parts.push(
    `${kOf(carriedOf(usage))} in (${Math.round(cacheRatio(usage) * 100)}% cached)`,
    `${kOf(usage.output_tokens)} out`,
  );
  return parts.join(" · ");
}

/**
 * The line under a turn in /jev saying what the API reports actually
 * answered, and what the requests carried. This is the intrinsic check: the
 * route line is what we asked for; this is what we got.
 */
function usageLine(attempt: Attempt): string | null {
  if (!attempt.usage) return null;
  return `          → ${answeredBy(attempt)} · ${costPhrase(attempt.usage, attempt.cost)}`;
}

/**
 * The summary under a finished reply: one block for everything the reply
 * took, however many turns it spanned. A reply that spawns background work
 * is several turns — the one you typed, then one per task that finished and
 * woke the loop — and a block under each read as one reply changing model
 * three times. So the turns are gathered and written once, at the end.
 *
 * Two lines as a rule: what answered and what it cost, then why it did not
 * run as asked, when it did not.
 *
 *   opus-5-6 ✓ xhigh · score 2.10 code · mobius-1-flash · $0.14 · 130k in (91% cached) · 2k out
 *   kept opus: haiku costs $4.41 vs $0.13
 *
 * Fenced, because markdown collapses leading whitespace and joins
 * consecutive lines into one paragraph: unfenced, the rows would render as
 * a single run-on.
 */
export function replySummary(turns: readonly Attempt[]): string | null {
  const main = turns.filter((t) => t.kind !== "agent");
  const agents = turns.filter((t) => t.kind === "agent");
  const priced = turns.filter((t) => t.usage !== undefined);
  if (main.length === 0 || priced.length === 0) return null;

  const rows: string[] = [];
  const head: string[] = [];

  // What answered.
  if (main.length === 1) {
    const only = main[0]!;
    if ("decision" in only) {
      const d = only.decision;
      head.push(
        `${only.usage ? answeredBy(only) : shortModel(d.model)} ${d.effort}`,
      );
      // How the tier was settled, always in this spot: the score, the
      // prompt's own pick, or the nudge carrying the last one on.
      const how = d.forced ? pickOf(d) : only.kind === "nudge" ? "continuing" : shortScoreOf(d);
      if (how !== "") head.push(how);
    } else {
      head.push(only.usage ? answeredBy(only) : "session model");
      head.push(`not routed: ${words(only.skipped)}`);
    }
  } else {
    // A tier the person named is marked, as the single-turn line says "your pick".
    const legs = main.map((t) =>
      "decision" in t
        ? `${t.decision.tier}${t.decision.forced ? ` (${pickOf(t.decision)})` : ""}${t.usage && !answeredBy(t).endsWith("✓") ? " ⚠" : ""}`
        : "session",
    );
    const woken = main.filter((t) => t.kind === "notify").length;
    const nudged = main.filter((t) => t.kind === "nudge").length;
    const because = [
      ...(woken > 0 ? [`${woken} woken by tasks`] : []),
      ...(nudged > 0 ? [`${nudged} nudged`] : []),
    ];
    head.push(
      `${main.length} turns: ${legs.join(", ")}` +
        (because.length > 0 ? ` (${because.join(", ")})` : ""),
    );
  }

  // The whole reply's cost.
  const sum = priced.reduce(
    (acc, t) => {
      const u = t.usage!;
      acc.input += u.input_tokens;
      acc.read += u.cache_read_input_tokens;
      acc.write += u.cache_creation_input_tokens;
      acc.output += u.output_tokens;
      if (t.cost !== undefined) acc.cost += t.cost;
      else acc.unpriced = true;
      return acc;
    },
    { input: 0, read: 0, write: 0, output: 0, cost: 0, unpriced: false },
  );
  const carried = sum.input + sum.read + sum.write;
  const cached = carried === 0 ? 0 : Math.round((100 * sum.read) / carried);
  if (!sum.unpriced) head.push(usd(sum.cost));
  head.push(`${kOf(carried)} in (${cached}% cached)`, `${kOf(sum.output)} out`);
  rows.push(head.join(" · "));

  // What its agents ran on and cost.
  if (agents.length > 0) {
    const legs = agents.map((a) => {
      const name = plain(a.agent?.type ?? "agent");
      // What ran it: the model the API reported, else the tier routed to.
      const on = a.usage
        ? shortModel(a.usage.model)
        : "decision" in a
          ? a.decision.tier
          : "its own model";
      return `${name} ${on}${a.cost !== undefined ? ` ${usd(a.cost)}` : ""}`;
    });
    rows.push(`agents: ${legs.join(", ")}`);
  }

  // Why a turn did not run exactly as asked.
  // (How the tier was settled is on the first line already; a multi-turn
  // reply counts its wake-ups and nudges there.)
  main.forEach((t, i) => {
    const why = reasonsOf(t).filter((r) => !r.startsWith("your pick") && !r.startsWith("you picked"));
    if (why.length === 0) return;
    rows.push(`${main.length > 1 ? `turn ${i + 1}: ` : ""}${why.join("; ")}`);
  });

  return ["```", ...rows, "```"].join("\n");
}

/** `medium for all`, or `medium (opus: xhigh, fable: xhigh)`. */
export function ceilingLine(ceiling: Ceiling): string {
  const counts = new Map<string, number>();
  for (const tier of TIERS)
    counts.set(ceiling[tier], (counts.get(ceiling[tier]) ?? 0) + 1);
  let common = ceiling.haiku;
  for (const tier of TIERS) {
    const effort = ceiling[tier];
    if ((counts.get(effort) ?? 0) > (counts.get(common) ?? 0)) common = effort;
  }
  const rest = TIERS.filter((t) => ceiling[t] !== common).map(
    (t) => `${t}: ${ceiling[t]}`,
  );
  return rest.length === 0
    ? `${common} for all`
    : `${common} (${rest.join(", ")})`;
}

/**
 * The report, as plain lines. Written so the first three tell you whether
 * the thing is on at all, which is the question that brings people here.
 */
export function statusReport(status: Status): string {
  // The engine prefixes the plugin's name; a header here said it twice.
  const lines: string[] = [""];

  lines.push(`  routing   ${status.enabled ? "on" : "off (/jev on)"}`);
  lines.push(`  surface   ${status.surface === null ? "unknown" : plain(status.surface)}`);

  // The reason names the fix: a missing key, a bad address.
  lines.push(
    status.router.ok
      ? `  router    ${new URL(status.router.url).host}: the decision models, scores and thresholds are on its web page`
      : `  router    NOT SET UP — ${words(status.router.reason)}; nothing will route`,
  );
  const left = planExcludes(status.plan, status.offer);
  const opened = planExcludes(status.plan).filter((t) => !left.includes(t));
  lines.push(
    `  plan      ${status.plan}${
      left.length > 0
        ? `: ${left.join(", ")} never chosen, unless the router's page names the last day of an offer`
        : opened.length > 0
          ? `, with ${opened.join(", ")} through ${status.offer} (an offer, set on the router's page)`
          : ""
    }`,
  );
  const off = TIERS.filter((t) => !status.offered.includes(t) && !left.includes(t));
  lines.push(`  tiers     ${status.offered.join(", ")}${off.length > 0 ? ` (off: ${off.join(", ")})` : ""}`);
  lines.push(
    `  price     ${
      status.price
        ? "on, a downgrade has to pay" +
          (status.upgradeMax === 0
            ? ", an upgrade may not cost more than staying"
            : status.upgradeMax !== null
              ? `, an upgrade may cost ${usd(status.upgradeMax)} over staying`
              : "")
        : "off (/jev price on)"
    }`,
  );
  lines.push(`  ceiling   ${ceilingLine(status.ceiling)}`);
  lines.push(`  session   ${sessionLine(status)}`);
  lines.push(`  cache     ${cacheLine(status)}`);
  lines.push(
    `  announce  ${status.announce ? (status.announceDetail ?? "on, a line per turn") : "off (/jev loud)"}`,
  );
  if (status.spent > 0) lines.push(`  spent     ${usd(status.spent)} this session`);

  lines.push("");
  if (status.attempts.length === 0) {
    lines.push("  No turns yet. Send a prompt, then run /jev again.");
    return lines.join("\n");
  }

  lines.push("  Recent turns, newest first:");
  for (const attempt of status.attempts) {
    lines.push(attemptLine(attempt));
    const usage = usageLine(attempt);
    if (usage !== null) lines.push(usage);
  }

  return lines.join("\n");
}

/** `claude-opus-5, running on fable` — the session's model and what is warm. */
function sessionLine(status: Status): string {
  const model = status.sessionModel === null ? "unknown" : plain(status.sessionModel);
  if (status.running === null) return `${model}, nothing routed yet`;
  // `[1m]` and a date are spellings of the same model; compared whole, not
  // as shown (a long Bedrock or Vertex id is cut for the line).
  return status.sessionModel !== null && sameModelAs(status.running.model, status.sessionModel)
    ? `${model}, still on it`
    : `${model}, running on ${status.running.tier}`;
}

/**
 * `1h writes · 201k context · fable→haiku pays below 3k`: which cache the
 * session writes, what the next turn carries, and where the cheapest
 * downgrade from the running tier stops paying, so a hold is predictable.
 */
function cacheLine(status: Status): string {
  const parts = [`${status.ttl} writes`];
  if (status.contextTokens === null) return `${parts[0]} · no context yet`;
  parts.push(`${kOf(status.contextTokens)} context`);
  const running = status.running;
  if (running !== null) {
    const from = running.tier;
    // A tier turned off is not a downgrade the router can make.
    const to = TIERS.find((t) => status.offered.includes(t) && isDowngrade(from, t));
    if (to !== undefined) {
      // The main loop's own output: a subagent's is its own conversation.
      const last = status.attempts.find((a) => "decision" in a && a.usage && a.kind !== "agent");
      const out = Math.min(
        last?.usage?.output_tokens ?? TYPICAL_OUTPUT_TOKENS,
        TYPICAL_OUTPUT_TOKENS,
      );
      // Cold as the switch is priced: a resumed cache that expired costs a
      // write to stay on as well.
      const be = breakEvenTokens(
        from,
        to,
        out,
        status.ttl,
        priceOfModel(running.model) ?? PRICE[from],
        status.cold,
      );
      // Never a figure above the real one: under 1k it is shown whole.
      parts.push(
        be === 0
          ? `${from}→${to} never pays`
          : `${from}→${to} pays below ${be < 1000 ? `${be}` : kOfDown(be)}`,
      );
    }
  }
  return parts.join(" · ");
}

/** The reply to `/jev on`, `/jev off` and anything unrecognised. */
export function toggleReply(enabled: boolean): string {
  return enabled
    ? "Routing on. The next turn picks its own model."
    : "Routing off. Turns run on the session model.";
}

/**
 * The line put at the top of each reply, as markdown.
 *
 * Markdown, because the line rides in the reply's own text and that is what
 * the transcript renders. A blockquote sets it off from prose with a rail
 * and dimmer text. Neither a render hook nor `$.ui.log` drew anything in the
 * desktop app, so this is the styling that is actually available.
 *
 *   > ✳️ opus · xhigh · score 2.10 code · mobius-1-flash · 224ms
 *   > ✳️ opus · low · score 0.12 information · mobius-1-flash · kept opus: haiku costs $1.02 vs $0.020 · 252ms
 *   > ⚠️ not routed: HTTP 401
 */
export function liveLine(attempt: Attempt): string {
  // One line, always: a reason carrying a newline (an engine error, say)
  // would break the blockquote and no longer read as this line.
  if ("skipped" in attempt) {
    return `> ⚠️ not routed: ${words(attempt.skipped)}`;
  }
  const d = attempt.decision;
  const parts = [
    d.tier,
    d.effort,
    scoreOf(d),
    ...reasonsOf(attempt),
    ...(originOf(attempt) ? [originOf(attempt)!] : []),
    // A clock stepped back mid-call gives a negative span; it reads as 0.
    `${Math.max(0, Math.round(attempt.ms))}ms`,
  ].filter((p) => p !== "");
  return oneLine(`> ✳️ ${parts.join(" · ")}`);
}

/**
 * The rule drawn under the line, closing it off from the reply.
 *
 * It needs the blank line before it: `---` on the line after text is a setext
 * heading underline, which would turn the route into a heading instead.
 */
export const REPLY_SEPARATOR = "\n\n---\n\n";

/**
 * What sits between the reply's last text and the summary. A blank line, so
 * the fence opens a block of its own instead of joining the last paragraph.
 */
export const FOOTER_SEPARATOR = "\n\n";

/**
 * A route line's own shape, as `liveLine` writes it: a tier, and the time
 * the decision took at the end; or the not-routed warning. Matching the shape, not
 * just the opening `> ⚠️ `, keeps a warning callout the model writes itself
 * ("> ⚠️ This force-pushes.") from being taken for a copied line.
 */
const ROUTE_LINE_BODY = `(?:✳️ (?:${TIERS.join("|")}) · [^\\n]*· \\d+(?:\\.\\d+)?ms|⚠️ not routed: [^\\n]*)`;
const ROUTE_LINE_SHAPE = new RegExp(`^> ${ROUTE_LINE_BODY}(?=\\n|$)`);

/** Whether text opens with a route line of the plugin's own shape. */
export function isRouteLine(text: string): boolean {
  return ROUTE_LINE_SHAPE.test(text);
}

/** A route line the model wrote itself at the start of its text, with the rule under it. */
const IMITATED_LINE = new RegExp(`^> ${ROUTE_LINE_BODY}(?:\\n+---(?:\\n+|$)|\\n+|$)`);

/**
 * `text` without a summary it ends in, and the blank lines before it. The
 * newlines are dropped by hand: a leading `\n*` in the pattern made a text
 * ending in many blank lines quadratic (100k of them took eight seconds).
 */
function withoutSummary(text: string): string {
  const at = summaryAt(text);
  if (at === -1) return text;
  let end = at;
  while (end > 0 && text[end - 1] === "\n") end--;
  return text.slice(0, end);
}

/**
 * Where a summary the model wrote itself at the end of its text opens, or
 * -1: a closing fence at the very end, after a newline; the fence before it
 * followed by a newline; no backtick between; a first line that reads
 * `(N% cached)`. By hand: the pattern this replaces rescanned a long
 * summary-shaped line from every position, quadratic in the reply.
 */
function summaryAt(text: string): number {
  const e = text.trimEnd().length;
  if (!text.slice(0, e).endsWith("\n```")) return -1;
  const close = e - 3;
  const open = text.lastIndexOf("```", close - 1);
  if (open === -1) return -1;
  const body = text.slice(open + 3, close);
  if (!body.startsWith("\n") || body.includes("`")) return -1;
  const eol = body.indexOf("\n", 1);
  return /\(\d+% cached\)/.test(body.slice(1, eol)) ? open : -1;
}

/** One line: newlines and the space around them become a single space. */
function oneLine(text: string): string {
  // Every line break a renderer honours, not only `\n`: a `\r` or U+2028
  // ends the route line early as surely. Other control characters (a
  // terminal's escape sequences) are dropped.
  const bare = text.replace(CONTROL, "");
  if (!LINE_BREAK.test(bare)) return bare;
  return bare
    .split(LINE_BREAK)
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .join(" ");
}

/** What a renderer may take for a line break. */
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;
/** Control characters that are not line breaks (tabs are spaces). */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0e-\x1f\x7f-\x84\x86-\x9f]/g;

/**
 * A reason from outside the plugin (an error's text, a provider's word) as
 * plain words for the route line, the summary and `/jev`: one line, with
 * nothing that closes a fence or opens a tag.
 */
export function words(text: string): string {
  const flat = oneLine(String(text).replace(/\t/g, " ")).replace(/[`<>]/g, "").replace(/ {2,}/g, " ");
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

/**
 * The model's text without a route line or summary it wrote itself. Both
 * are in its past replies, so it copies them: seen 2026-09-23, a footer with
 * made-up figures ($0.21, 450k in) typed above the real one, which read as a
 * second copy of the plugin. Only the ends of the text are touched, so a
 * line or summary quoted in the middle of a reply stays.
 */
export function withoutImitations(text: string): string {
  return withoutSummary(text.replace(IMITATED_LINE, ""));
}

/** How a route line opens, for telling a partial one from ordinary text. */
const LINE_OPENERS = ["> ✳️ ", "> ⚠️ "];

/** Every way a route line's first words can read, once past its opener. */
const LINE_STARTS = ["> ⚠️ not routed: ", ...TIERS.map((t) => `> ✳️ ${t} · `)];

/** Whether a first line still being streamed could turn out to be a route line. */
function couldBeRouteLine(partial: string): boolean {
  const line = partial.slice(0, ROUTE_LINE_MAX + 1).split("\n", 1)[0]!;
  return LINE_STARTS.some((s) => s.startsWith(line) || line.startsWith(s));
}

/**
 * The most a summary the model copied can run to. The plugin's own is a
 * line a turn under a head line; past this a fence is the model's own code,
 * streamed rather than held, and left alone at the end.
 */
const SUMMARY_MAX = 16_000;

/**
 * The longest first line a route line can have. Past it the block's start
 * is ordinary text, streamed rather than held for a newline.
 */
const ROUTE_LINE_MAX = 1_000;

/** The longest first line a summary can have: all of one, at most. */
const SUMMARY_HEAD_MAX = SUMMARY_MAX;

/** Blank lines after a copied rule waited for, before the text after it streams. */
const RULE_TAIL_MAX = 1_024;

/** A summary's first line, once the fence has opened. */
const SUMMARY_HEAD = /^[^\n`]*\(\d+% cached\)/;

/**
 * `withoutImitations` for text that streams in pieces. The engine hands a
 * block's text over a few tokens at a time, so a copied line or summary is
 * spread across many chunks and no single one matches. This holds back only
 * what could still turn out to be one: the start of a block until its first
 * line is settled, and a fence until its first line shows whether it is a
 * summary (a summary fence is held to the end of the block). Everything else
 * passes straight through.
 *
 * Held text rides out on the latest held chunk, so the engine still gets a
 * chunk it streamed (with its `ref`) and the block's text stays whole.
 */
export class ImitationFilter<C extends { kind: "text"; index: number; text: string }> {
  private block = -1;
  private settled = false;
  private held = "";
  private carrier: C | null = null;
  /** How far past a copied route line's newline the held text is blank lines. */
  private blanksTo = 0;
  /**
   * `held` opens with a fence already found to be a summary's start, as long
   * as it was when checked: text added after it is checked on its own,
   * rather than the whole fence rescanned for every piece.
   */
  private pinned: { fence: number; length: number; close: number; open?: true } | null = null;

  /** A text piece in; the pieces to pass on now. */
  push(chunk: C): C[] {
    const out = chunk.index === this.block ? [] : this.end();
    if (chunk.index !== this.block) {
      this.block = chunk.index;
      this.settled = false;
      this.blanksTo = 0;
    }
    this.held += chunk.text;
    this.carrier = chunk;
    const now = this.release(false);
    if (now !== "") out.push({ ...chunk, text: now });
    if (this.held === "") this.carrier = null;
    return out;
  }

  /** The block is over (another block, a non-text chunk, the end): what is still held. */
  end(): C[] {
    if (this.carrier === null) return [];
    const text = this.release(true);
    const carrier = this.carrier;
    this.carrier = null;
    return text === "" ? [] : [{ ...carrier, text }];
  }

  /** Takes what can go out now off `held`; with `final`, all of it. */
  private release(final: boolean): string {
    if (!this.settled) {
      const h = this.held;
      const opener = LINE_OPENERS.find((o) => h.startsWith(o));
      if (opener === undefined || !couldBeRouteLine(h)) {
        // Still possibly the start of a line: wait for more.
        if (!final && LINE_OPENERS.some((o) => o.startsWith(h))) return "";
      } else {
        const eol = h.indexOf("\n");
        // Still waiting for the line to end, while it is short enough to be one.
        if (eol === -1 && !final && h.length <= ROUTE_LINE_MAX) return "";
        if (eol === -1 && !final) {
          // Too long to be a route line: ordinary text, streamed as it is.
          this.settled = true;
          return this.release(false);
        }
        if (eol !== -1) {
          // The rule under it may still be arriving, in either shape: any
          // number of blank lines, then a rule. The blank lines are counted
          // as they arrive, not rescanned for each piece.
          if (this.blanksTo < eol + 1) this.blanksTo = eol + 1;
          while (this.blanksTo < h.length && h[this.blanksTo] === "\n") this.blanksTo++;
          const tail = h.slice(this.blanksTo);
          // Waited through a screenful or so of them at most: holding a long
          // run costs a copy of it per piece, and a model does not copy one.
          if (
            !final &&
            this.blanksTo - eol <= RULE_TAIL_MAX &&
            tail.length <= RULE_TAIL_MAX &&
            /^(?:-{1,2}|---\n*)?$/.test(tail)
          )
            return "";
        }
        this.held = h.replace(IMITATED_LINE, "");
      }
      this.settled = true;
    }
    if (final) {
      const all = withoutSummary(this.held);
      this.held = "";
      this.pinned = null;
      return all;
    }
    if (this.stillPinned()) return "";
    this.pinned = null;
    const from = this.holdFrom(this.held);
    const now = this.held.slice(0, from);
    this.held = this.held.slice(from);
    // Held from a fence (after the blank lines held with it) whose first
    // line is in: pinned, so later pieces are checked on their own.
    const fence = from === 0 ? this.held.search(/[^\n]/) : -1;
    if (fence !== -1 && this.held.startsWith("```\n", fence)) {
      this.pinned =
        this.held.indexOf("\n", fence + 4) !== -1
          ? { fence, length: this.held.length, close: this.held.indexOf("\n```", fence + 4) }
          : // Its first line still arriving: held while it has no backtick.
            { fence, length: this.held.length, close: -1, open: true };
    }
    return now;
  }

  /**
   * Whether the pinned summary fence still holds with what was added since:
   * no longer than a summary, and nothing but blank space after its close.
   */
  private stillPinned(): boolean {
    const pin = this.pinned;
    if (pin === null || this.held.length - pin.fence - 3 > SUMMARY_MAX) return false;
    if (pin.open) {
      // A newline ends the first line: checked whole, once. A backtick in
      // it means no summary.
      const added = this.held.slice(pin.length);
      if (/[\n`]/.test(added)) return false;
      this.pinned = { ...pin, length: this.held.length };
      return true;
    }
    let close = pin.close;
    if (close === -1) close = this.held.indexOf("\n```", Math.max(pin.fence + 4, pin.length - 4));
    if (close !== -1 && /\S/.test(this.held.slice(Math.max(close + 4, pin.length)))) return false;
    this.pinned = { fence: pin.fence, length: this.held.length, close };
    return true;
  }

  /** Where text that could still be a summary starts; the length when none. */
  private holdFrom(text: string): number {
    for (let p = text.indexOf("```"); p !== -1; p = text.indexOf("```", p + 3)) {
      if (p > 0 && text[p - 1] !== "\n") continue;
      const after = text.slice(p + 3);
      if (!"\n".startsWith(after.slice(0, 1))) continue; // ```bash and the like
      // Too long for a summary: the model's own fence, and it streams.
      if (after.length > SUMMARY_MAX) continue;
      if (after === "") return this.backToBlankLines(text, p);
      const eol = after.indexOf("\n", 1);
      // A first line longer than any summary's is the model's own.
      if (eol === -1 ? after.length > SUMMARY_HEAD_MAX : eol > SUMMARY_HEAD_MAX) continue;
      const head = after.slice(1, eol === -1 ? undefined : eol);
      if (eol === -1 || SUMMARY_HEAD.test(head)) {
        if (eol === -1 && !/^[^\n`]*$/.test(head)) continue;
        // Closed, with text after it: quoted mid-reply, and it streams.
        const close = after.indexOf("\n```", eol);
        if (close !== -1 && /\S/.test(after.slice(close + 4))) continue;
        return this.backToBlankLines(text, p);
      }
    }
    // A fence may be starting at the very end.
    const tail = text.match(/(?:^|\n)`{1,2}$/);
    if (tail) return this.backToBlankLines(text, tail.index! + (tail[0].startsWith("\n") ? 1 : 0));
    // Trailing newlines wait for what follows: a fence after them would take
    // them with it.
    return this.backToBlankLines(text, text.length);
  }

  /**
   * Holds the blank lines before a fence with it, so none dangle if it goes:
   * up to a screenful, not an unbounded run, which would be rescanned on
   * every piece.
   */
  private backToBlankLines(text: string, p: number): number {
    for (let held = 0; p > 0 && text[p - 1] === "\n" && held < 64; held++) p--;
    return p;
  }
}

/**
 * The reply to a `/jev` argument nothing reads. A removed toggle
 * (`/jev xhigh on`) is pointed at the ceiling that replaced it.
 */
export function unknownCommandReply(arg: string, legacy: boolean): string {
  const usage =
    "/jev (status), on, off, quiet, loud, display [auto|render|log|inline], price [on|off], " +
    "tiers [on|off <tier>], ceiling <effort> [tiers], or an effort on its own (/jev xhigh opus). " +
    "How prompts are judged, the history and your verdicts are on 2631-Router's web page.";
  return legacy
    ? `"/jev ${arg}" was one of the old effort toggles; the ceiling replaced them. ` +
        `Try /jev ceiling xhigh to allow up to xhigh, or /jev ceiling medium to cap there. ${usage}`
    : `"/jev ${arg}" is not a command. ${usage}`;
}

/** The reply to `/jev quiet` and `/jev loud`. */
export function announceReply(announce: boolean): string {
  return announce
    ? "Each route is announced in the transcript."
    : "Routing quietly. Run /jev to see what it has been doing.";
}

/**
 * Reads `/jev tiers`, `/jev tiers off haiku`, `/jev tiers on haiku`: which
 * tiers the router may choose from. Turning off the last one is refused
 * (`/jev off` is for that), and so is turning on one the plan does not cover:
 * that would run it on paid credits.
 */
export function tiersCommand(rest: string, off: readonly Tier[], plan: Plan, offer: string | null = null): { off: Tier[]; text: string } {
  const excluded = planExcludes(plan, offer);
  const say = (text: string, next: readonly Tier[] = off) => ({ off: [...next], text });
  // Commas and semicolons separate as spaces do, as JEV_ROUTER_EXCLUDE reads them.
  const [onOff, ...names] = rest.trim().toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (onOff === undefined) return say(tiersReply(off, plan, offer));
  if (onOff !== "on" && onOff !== "off")
    return say(`"${onOff}" is not on or off. /jev tiers off haiku drops a tier, /jev tiers on haiku brings it back.`);
  if (names.length === 0) return say(`Name at least one tier: ${TIERS.join(", ")}. /jev tiers ${onOff} haiku.`);
  const unknown = names.filter((n) => !(TIERS as string[]).includes(n));
  if (unknown.length > 0)
    return say(`"${unknown.join(", ")}" ${unknown.length === 1 ? "is" : "are"} not a tier. Use ${TIERS.join(", ")}.`);
  const paid = names.filter((n) => excluded.includes(n as Tier));
  if (onOff === "on" && paid.length > 0)
    return say(`${paid.join(", ")} is not in the ${plan} plan and would run on paid credits, so the router never chooses it. In an offer? Set its last day on the router's web page; JEV_ROUTER_PLAN names another plan.`);
  const next = TIERS.filter((t) => (names.includes(t) ? onOff === "off" : off.includes(t)));
  if (TIERS.every((t) => next.includes(t) || excluded.includes(t)))
    return say("At least one tier has to stay on. /jev off turns routing off entirely.");
  return say(tiersReply(next, plan, offer), next);
}

function tiersReply(off: readonly Tier[], plan: Plan, offer: string | null): string {
  const on = offeredTiers(off, plan, offer);
  const dropped = TIERS.filter((t) => !on.includes(t) && !planExcludes(plan, offer).includes(t));
  return dropped.length === 0
    ? `The router chooses from ${on.join(", ")}. /jev tiers off haiku drops one.`
    : `The router chooses from ${on.join(", ")}; ${dropped.join(", ")} off. /jev tiers on brings one back.`;
}

/**
 * Reads `/jev ceiling`, `/jev ceiling xhigh`, `/jev ceiling xhigh fable opus`,
 * `/jev ceiling off`. A bare `ceiling` reports; an effort sets it on every
 * tier, or on the tiers named after it; `off` lifts every cap (which is max).
 * An unreadable effort or tier changes nothing and says so.
 */
export function ceilingCommand(
  rest: string,
  current: Ceiling,
): { ceiling: Ceiling; text: string } {
  // Commas and semicolons separate as spaces do, as JEV_ROUTER_EXCLUDE reads them.
  const parts = rest.trim().toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (parts.length === 0) {
    return { ceiling: current, text: ceilingReply(current) };
  }
  const effort = effortNamed(parts[0] ?? "");
  if (effort === null) {
    return {
      ceiling: current,
      text:
        `"${parts[0]}" is not an effort. Use ${EFFORTS.join(", ")} ` +
        "or off; /jev ceiling xhigh fable raises one tier.",
    };
  }
  const names = parts.slice(1);
  const unknown = names.filter((n) => !(TIERS as string[]).includes(n));
  if (unknown.length > 0) {
    return {
      ceiling: current,
      text:
        `"${unknown.join(", ")}" ${unknown.length === 1 ? "is" : "are"} not ` +
        `a tier. Use ${TIERS.join(", ")}.`,
    };
  }
  const next = withCeiling(
    current,
    effort,
    names.length === 0 ? TIERS : (names as Tier[]),
  );
  return { ceiling: next, text: ceilingReply(next) };
}

function ceilingReply(ceiling: Ceiling): string {
  return (
    `Effort ceiling: ${ceilingLine(ceiling)}. Anything above it is capped ` +
    "and the line says what it wanted. /jev ceiling xhigh raises every " +
    "tier, /jev ceiling xhigh fable one, /jev ceiling off lifts them."
  );
}
