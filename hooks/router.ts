/**
 * Asking 2631-Router where a prompt belongs (`POST /v1/decide`). Everything
 * about the decision lives there: the decision models, their keys and order,
 * the questions, the thresholds, and when a running conversation moves. The
 * plugin sends the text and what the conversation runs on, and gets a level
 * back: 0 to 3, light to heavy, one per tier.
 *
 * `fetch` and `sleep` are arguments rather than imports, so this file runs
 * under plain `node` in tests, with no engine and no network.
 */

import { EFFORTS, TIERS, type Decision, type Effort, type Tier } from "./policy.ts";

/**
 * How long a turn waits for the router. Its own budget for the decision models
 * is 1.5 seconds unless its web page says otherwise; the rest is the way there
 * and back. It stays well under the 10 seconds a hook gets.
 */
export const TIMEOUT_MS = 3000;

/** Your router's address and key, or why it cannot be asked. */
export type Router = { ok: true; url: string; key: string } | { ok: false; reason: string };

/**
 * `ROUTER_BASE_URL` and `ROUTER_API_KEY`. The key goes to that address and
 * nowhere else, so the address must be https and carry no login of its own.
 */
export function routerOf(base: string | undefined, key: string | undefined): Router {
  const address = (base ?? "").trim();
  const apiKey = (key ?? "").trim();
  if (address === "") return { ok: false, reason: "ROUTER_BASE_URL is not set" };
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { ok: false, reason: "ROUTER_BASE_URL is not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "ROUTER_BASE_URL must use https" };
  if (url.username !== "" || url.password !== "")
    return { ok: false, reason: "ROUTER_BASE_URL must not carry a login; use ROUTER_API_KEY" };
  if (apiKey === "") return { ok: false, reason: "ROUTER_API_KEY is not set" };
  // A line break or space cannot go in a header: the request would fail with
  // an error quoting the header, key and all.
  if (!/^[\x21-\x7e]+$/.test(apiKey))
    return { ok: false, reason: "ROUTER_API_KEY has a line break, space or other character a key cannot have" };
  // Copied with its `/v1` or a slash at the end, the address is the same router.
  const path = url.pathname.replace(/\/$/, "").replace(/\/v1$/, "");
  return { ok: true, url: `${url.origin}${path}/v1/decide`, key: apiKey };
}

export type HttpInitLike = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };
export type HttpResponseLike = { ok: boolean; status: number; text: string };

/** The router's answer. `level` is always one of the levels offered. */
export type Answer = {
  tier: Tier;
  /** 0 to 3, and which kind of question weighed most; null when no decision model answered. */
  score: number | null;
  domain: string | null;
  effort: Effort | null;
  /** Why the conversation stays although the score falls in another level. */
  held: string | null;
  /** The decision model that answered. */
  decider: string | null;
  /** Why none did: `tier` is then where the conversation was, or the router's fallback. */
  failed: string | null;
  /** The last day of the offer that runs now, in which the plan covers every tier. */
  offer: string | null;
};

export type Asked = { ok: true; answer: Answer; ms: number } | { ok: false; reason: string; ms: number };

export type AskArgs = {
  fetch: (url: string, init?: HttpInitLike) => Promise<HttpResponseLike>;
  /** The engine's `$.clock.sleep`; `signal` ends the wait early, so no timer outlives the call. */
  sleep: (ms: number, options?: { signal?: AbortSignal }) => Promise<unknown>;
  router: Router;
  text: string;
  offered: readonly Tier[];
  /** The tiers the plan covers only during an offer: whether one runs is the router's to say. */
  onOffer?: readonly Tier[];
  /** What the conversation runs on, for the router to hold it there or move it. */
  running?: Decision | null;
  /** Who asks, for the router's history. */
  client?: string;
  /** Aborted by the caller when the answer is no longer wanted (a newer copy took the turn). */
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
};

/**
 * Asks the router, and answers with its decision or a reason. A failure is a
 * pass for the turn, but a named one, so the session can say why a turn went
 * unrouted instead of going quiet.
 */
export async function askRouter(args: AskArgs): Promise<Asked> {
  const { router, running, now = () => Date.now(), timeoutMs = TIMEOUT_MS } = args;
  const started = now();
  const failed = (reason: string): Asked => ({ ok: false, reason, ms: now() - started });
  if (!router.ok) return failed(router.reason);
  if (args.text.trim() === "") return failed("empty prompt");
  if (args.signal?.aborted) return failed("ceded");

  const body = {
    text: args.text,
    levels: args.offered.map((t) => TIERS.indexOf(t)),
    ...(args.onOffer?.length ? { offer_levels: args.onOffer.map((t) => TIERS.indexOf(t)) } : {}),
    ...(running ? { previous: TIERS.indexOf(running.tier), previous_effort: running.effort } : {}),
    client: args.client ?? "Claude Code",
  };
  // Ends the wait when the answer is in, and the request when it is not wanted
  // any more, where the fetch honours a signal (the engine's does not).
  const waiting = new AbortController();
  const request = new AbortController();
  let cede = () => {};
  try {
    const response = await Promise.race([
      // Inside an async function, so a fetch that throws at once is a rejection too.
      (async () =>
        args.fetch(router.url, {
          method: "POST",
          headers: { authorization: `Bearer ${router.key}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        }))(),
      args.sleep(timeoutMs, { signal: waiting.signal }).then(
        () => `timed out after ${timeoutMs}ms`,
        () => new Promise<never>(() => {}),
      ),
      new Promise<string>((resolve) => {
        cede = () => resolve("ceded");
        args.signal?.addEventListener("abort", cede);
      }),
    ]);
    if (typeof response === "string") {
      request.abort();
      return failed(response);
    }
    if (!response) return failed("no response");
    if (!response.ok) return failed(`HTTP ${response.status}`);
    const answer = answerOf(response.text, args.offered, args.onOffer);
    return answer === null ? failed("answered something else than a decision") : { ok: true, answer, ms: now() - started };
  } catch (error) {
    return failed(`request failed: ${shortError(error, router.key)}`);
  } finally {
    waiting.abort();
    args.signal?.removeEventListener("abort", cede);
  }
}

/** The router's reply as an answer, or null when it is not one. */
export function answerOf(text: string, offered: readonly Tier[] = TIERS, onOffer: readonly Tier[] = []): Answer | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const words = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const tier = TIERS[raw.level as number];
  const offer = /^\d{4}-\d\d-\d\d$/.test(words(raw.offer) ?? "") ? (raw.offer as string) : null;
  if (tier === undefined || !(offered.includes(tier) || (offer !== null && onOffer.includes(tier)))) return null;
  return {
    tier,
    score: typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : null,
    domain: words(raw.domain),
    effort: EFFORTS.find((e) => e === raw.effort) ?? null,
    held: words(raw.held),
    decider: words(raw.decider),
    failed: words(raw.failed),
    offer,
  };
}

/**
 * Whatever was thrown, as a few words for the route line: without the key or
 * any Bearer credential, on one line, and without the engine's
 * "<plugin>: $.http.fetch(<url>) failed:" in front.
 */
export function shortError(error: unknown, key = ""): string {
  let text = "";
  try {
    const said = error instanceof Error ? error.message : error;
    if (typeof said === "string") text = said;
  } catch {
    // An error whose message cannot be read.
  }
  if (key.length >= 4) text = text.split(key).join("…");
  const plain = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\bBearer \S+/gi, "Bearer …")
    .replace(/^.{0,80}?\$\.http\.fetch\([^)]*\) failed: /, "")
    .trim();
  if (plain === "") return "unknown error";
  return plain.length > 60 ? `${plain.slice(0, 57)}…` : plain;
}
