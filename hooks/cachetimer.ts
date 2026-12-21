/**
 * How long each model's prompt cache stays warm, for the countdown in the
 * footer (or the band above the prompt where a surface draws no footer).
 *
 * Claude's prompt cache is per model and lives for a fixed time from the
 * request that last read or wrote it: five minutes or an hour, as the write
 * asked. Each request that hits it starts the time over. The engine reports
 * per response how much was written for which lifetime
 * (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`, either at the
 * top level or nested under `cache_creation`); a response that only read
 * keeps the lifetime its model's cache was last written with.
 *
 * Pure functions only: register.ts keeps the marks, the clock and the redraw.
 */

import { sameModelAs, type Ttl } from "./pricing.ts";

/** One model's cache: when a request last read or wrote it, and for how long it holds. */
export type CacheMark = { model: string; at: number; ttl: Ttl };

export const TTL_MS: Readonly<Record<Ttl, number>> = { "5m": 5 * 60_000, "1h": 60 * 60_000 };

/** No more marks than this are kept; the oldest go first. */
const MARKS_MAX = 8;

/** The usage fields a cache mark is read from, as a step's stop chunk carries them. */
export type CacheUsage = {
  model?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  ephemeral_5m_input_tokens?: unknown;
  ephemeral_1h_input_tokens?: unknown;
  cache_creation?: unknown;
};

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The lifetime a response left its model's cache with, or null when it
 * neither read nor wrote the cache. A write that names both lifetimes holds
 * for the shorter, as the engine counts it; a write that names none is taken
 * at `fallback` (`JEV_ROUTER_CACHE_TTL`); a read alone renews the lifetime
 * the cache was last written with.
 */
export function ttlOfUsage(usage: CacheUsage, previous: Ttl | undefined, fallback: Ttl): Ttl | null {
  const nested =
    typeof usage.cache_creation === "object" && usage.cache_creation !== null
      ? (usage.cache_creation as { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown })
      : undefined;
  const five = count(usage.ephemeral_5m_input_tokens) || count(nested?.ephemeral_5m_input_tokens);
  const hour = count(usage.ephemeral_1h_input_tokens) || count(nested?.ephemeral_1h_input_tokens);
  if (five > 0) return "5m";
  if (hour > 0) return "1h";
  if (count(usage.cache_creation_input_tokens) > 0) return fallback;
  if (count(usage.cache_read_input_tokens) > 0) return previous ?? fallback;
  return null;
}

/**
 * The marks after a response sent at `at`: its model's mark set afresh, the
 * others kept while they are still warm. Unchanged (the same array) when the
 * response touched no cache or names no model.
 */
export function noteCache(
  marks: readonly CacheMark[],
  at: number,
  usage: CacheUsage,
  fallback: Ttl,
): readonly CacheMark[] {
  const model = typeof usage.model === "string" ? usage.model : "";
  if (model === "" || !Number.isFinite(at)) return marks;
  const previous = marks.find((m) => sameModelAs(m.model, model));
  const ttl = ttlOfUsage(usage, previous?.ttl, fallback);
  if (ttl === null) return marks;
  const others = marks.filter((m) => !sameModelAs(m.model, model) && leftMs(m, at) > 0);
  return [{ model, at, ttl }, ...others].slice(0, MARKS_MAX);
}

/** Milliseconds until the mark's cache expires at `now`; 0 or less once it has. */
export function leftMs(mark: CacheMark, now: number): number {
  return mark.at + TTL_MS[mark.ttl] - now;
}

/** `59:41`, `4:03`, `0:07`: minutes and seconds, rounded up so 0:00 means expired. */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The mark of the model that answered last: the cache the next request will read. */
export function currentMark(marks: readonly CacheMark[]): CacheMark | null {
  let best: CacheMark | null = null;
  for (const m of marks) if (best === null || m.at > best.at) best = m;
  return best;
}

/** `cache 59:41` while warm, `cache cold` once expired, null before any request. */
export function cacheLabel(marks: readonly CacheMark[], now: number): string | null {
  const mark = currentMark(marks);
  if (mark === null) return null;
  const left = leftMs(mark, now);
  return left > 0 ? `cache ${clockText(left)}` : "cache cold";
}

/** The footer's cache label, as `withCacheLabel` recognises an earlier one. */
const CACHE_MODE = /^cache (cold|\d+:\d\d)$/;

/** The footer's modes with the cache label at the end, an earlier one replaced. */
export function withCacheLabel(modes: readonly string[], label: string | null): readonly string[] {
  const cleared = modes.filter((m) => !CACHE_MODE.test(m));
  return label === null ? cleared : [...cleared, label];
}

/** A short model name for a line: `claude-opus-5-5-20261101` reads `opus-5-5`. */
function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "").replace(/\[[^\]]*\]$/, "");
}

/**
 * One line per model for `/jev`: `opus-5-5 59:41 left (1h)`, the model that
 * answered last first, or `cold` for one that has expired.
 */
export function cacheReport(marks: readonly CacheMark[], now: number): string[] {
  const current = currentMark(marks);
  const ordered = current === null ? [] : [current, ...marks.filter((m) => m !== current)];
  return ordered.map((m) => {
    const left = leftMs(m, now);
    return `${shortModel(m.model)} ${left > 0 ? `${clockText(left)} left` : "cold"} (${m.ttl})`;
  });
}

/** Local wall-clock `HH:MM` for a timestamp, so a static reply stays readable later. */
function wallClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * A single cache line for the reply summary block, which reaches every surface
 * including ones that draw neither `SessionMode` nor `AbovePrompt`.
 * E.g. `cache: opus-5-5 59:41 left (1h, until 16:26)` or `cache: opus-5-5 cold (1h)`.
 */
export function cacheSummaryLine(marks: readonly CacheMark[], now: number): string | null {
  const mark = currentMark(marks);
  if (mark === null) return null;
  const left = leftMs(mark, now);
  const model = shortModel(mark.model);
  if (left <= 0) return `cache: ${model} cold (${mark.ttl})`;
  return `cache: ${model} ${clockText(left)} left (${mark.ttl}, until ${wallClock(mark.at + TTL_MS[mark.ttl])})`;
}

/** Inserts `line` as the last row inside a fenced `replySummary` block. */
export function withCacheSummary(summary: string, line: string | null): string {
  if (line === null) return summary;
  const end = summary.lastIndexOf("\n```");
  if (end === -1) return summary;
  return `${summary.slice(0, end)}\n${line}${summary.slice(end)}`;
}

/** Saved marks that are well formed, or none. */
export function marksOf(raw: unknown): CacheMark[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (m): m is CacheMark =>
        typeof m === "object" &&
        m !== null &&
        typeof (m as CacheMark).model === "string" &&
        (m as CacheMark).model !== "" &&
        typeof (m as CacheMark).at === "number" &&
        Number.isFinite((m as CacheMark).at) &&
        ((m as CacheMark).ttl === "5m" || (m as CacheMark).ttl === "1h"),
    )
    .slice(0, MARKS_MAX)
    .map((m) => ({ model: m.model, at: m.at, ttl: m.ttl }));
}

/** `JEV_ROUTER_CACHE_TIMER`: on unless 0, false, off, no or none. */
export function cacheTimerOn(raw: string | undefined): boolean {
  return !/^(0|false|off|no|none)$/i.test((raw ?? "").trim());
}
