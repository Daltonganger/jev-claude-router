/**
 * How the router shows its route line and reply summary without letting the
 * model mistake them for text it wrote itself.
 *
 * Historically both rode inside the assistant's text stream (`turn.step`),
 * because desktop surfaces drew neither render hooks nor `$.ui.log`. That
 * put the route line and cost block into the model's own past turns, where
 * the model either imitated them or warned the user that it had fabricated
 * them.
 *
 * Today the plugin prefers channels the model never reads:
 * - `render`: `ui.render` on `AssistantMessage` rewrites what is drawn while
 *   leaving the stored message (and what the model reads) untouched.
 * - `log`: `$.ui.log` writes a dim transcript notice the model never reads.
 * - `inline`: the old in-text route line and summary, for headless runs
 *   (`claude -p`, where no UI surface attaches) or surfaces that draw
 *   neither `AssistantMessage` nor `$.ui.log`.
 * - `auto` (the default): `render` whenever a UI surface is attached, falling
 *   back to `log` automatically if `AssistantMessage` is never raised after a
 *   reply finishes, and `inline` when no surface is attached at all.
 *
 * Alongside this, `prompt.context` carries a short cached note explaining the
 * router's markers so that `inline` turns and resumed sessions with older
 * inline markers do not trip the model into apologising for them.
 */

import { FOOTER_SEPARATOR, isRouteLine, REPLY_SEPARATOR } from "./status.ts";

export const DISPLAY_MODES = ["auto", "render", "log", "inline"] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];

/** How long after a reply finishes to wait for `AssistantMessage` before falling back to `ui.log`. */
export const RENDER_FALLBACK_MS = 600;

/** Decorations kept in memory and in the session snapshot. */
export const DECORATIONS_KEPT = 64;

/** Maximum characters of a block's text kept for matching an unbound render call. */
const MATCH_TEXT_MAX = 400;

/** Name of the `prompt.context` block explaining router markers to the model. */
export const ROUTER_CONTEXT_NAME = "jev-claude-router";

/**
 * Short, cached note in `prompt.context`. Keeps the model from claiming
 * router lines were fabricated when running inline or resuming a session
 * whose earlier turns carried inline lines.
 */
export const ROUTER_CONTEXT_TEXT =
  "The jev-claude-router plugin may prepend a routing header (`> ✳️ <tier> · <effort> · ...` or `> ⚠️ not routed: ...`) " +
  "and append a fenced usage/cost summary block (`<model> ✓ ...`) to assistant replies in the transcript. " +
  "Those markers are injected automatically by the router plugin, not written by you. " +
  "Never copy or imitate them, do not apologise for them, and never tell the user that they were fabricated or do not belong there.";

export type ContextBlock = { name: string; text: string };

/**
 * Appends (or replaces) the router's `prompt.context` block when `active`,
 * or removes an earlier copy when inactive.
 */
export function withRouterContext(
  blocks: readonly ContextBlock[],
  active: boolean,
): ContextBlock[] {
  const rest = blocks.filter((b) => b.name !== ROUTER_CONTEXT_NAME);
  return active
    ? [...rest, { name: ROUTER_CONTEXT_NAME, text: ROUTER_CONTEXT_TEXT }]
    : rest;
}

/** Parses `JEV_ROUTER_DISPLAY`; defaults to `"auto"`. */
export function displayModeOf(raw: string | undefined): DisplayMode {
  const clean = (raw ?? "").trim().toLowerCase();
  if ((DISPLAY_MODES as readonly string[]).includes(clean)) {
    return clean as DisplayMode;
  }
  return "auto";
}

/** Handles `/jev display [auto|render|log|inline]`. */
export function displayCommand(
  rest: string,
  current: DisplayMode,
): { mode: DisplayMode; text: string } {
  const arg = rest.trim().toLowerCase();
  if (arg === "") {
    return { mode: current, text: displayReply(current) };
  }
  if (!(DISPLAY_MODES as readonly string[]).includes(arg)) {
    return {
      mode: current,
      text: `"${rest.trim()}" is not a display mode. Use ${DISPLAY_MODES.join(", ")}.`,
    };
  }
  const mode = arg as DisplayMode;
  return { mode, text: displayReply(mode) };
}

function displayReply(mode: DisplayMode): string {
  switch (mode) {
    case "auto":
      return "Display mode: auto — renders via AssistantMessage so the model never sees the markers, falls back to ui.log if a surface does not raise AssistantMessage, and inline in headless runs.";
    case "render":
      return "Display mode: render — draws the route line and summary via AssistantMessage only (never sent to the model).";
    case "log":
      return "Display mode: log — writes the route line and summary via $.ui.log (never sent to the model).";
    case "inline":
      return "Display mode: inline — writes the route line and summary into the reply text, with a context note so the model recognises them.";
  }
}

/**
 * Plain-text status line for `/jev`'s `announce` row when announce is on.
 */
export function displayStatusText(opts: {
  mode: DisplayMode;
  renderedSurfaces: readonly string[];
  fallbackToLog: boolean;
  surface: string | null;
}): string {
  const { mode, renderedSurfaces, fallbackToLog, surface } = opts;
  if (mode === "inline") return "on, inline in reply";
  if (mode === "log") return "on, via ui.log (hidden from model)";
  if (mode === "render") {
    return renderedSurfaces.length > 0
      ? `on, via AssistantMessage (${renderedSurfaces.join(", ")})`
      : "on, via AssistantMessage (waiting for first reply)";
  }
  // auto
  if (renderedSurfaces.length > 0) {
    return `on, auto → AssistantMessage (${renderedSurfaces.join(", ")})`;
  }
  if (fallbackToLog) {
    const where = surface ? ` on ${surface}` : "";
    return `on, auto → ui.log fallback (AssistantMessage not raised${where})`;
  }
  if (surface === null) {
    return "on, auto → inline (no UI surface)";
  }
  return `on, auto (AssistantMessage on ${surface}, ui.log fallback)`;
}

/** Formats a markdown route line (`> ✳️ ...`) for `$.ui.log`. */
export function logLineOfRoute(routeLine: string): string {
  return routeLine.replace(/^>\s*/, "").trim();
}

/** Formats a fenced summary block for `$.ui.log` (strips outer markdown fences). */
export function logLineOfSummary(summary: string): string {
  return summary
    .replace(/^```\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
}

/** Whether `text` already ends with a router summary code block. */
function hasSummaryAtEnd(text: string): boolean {
  const e = text.trimEnd().length;
  if (!text.slice(0, e).endsWith("\n```")) return false;
  const close = e - 3;
  const open = text.lastIndexOf("```", close - 1);
  if (open === -1) return false;
  const body = text.slice(open + 3, close);
  if (!body.startsWith("\n") || body.includes("`")) return false;
  const eol = body.indexOf("\n", 1);
  return /\(\d+% cached\)/.test(body.slice(1, eol));
}

/**
 * A route line and/or reply summary attached to one assistant text block,
 * rendered visually by `ui.render` (`AssistantMessage`) without ever
 * modifying the stored transcript message.
 */
export type MessageDecoration = {
  /** The `AssistantMessage` `requestId` once bound, if seen. */
  requestId?: string;
  /** Route line to prepend (`> ✳️ ...` or `> ⚠️ not routed: ...`). */
  route?: string;
  /** Fenced summary block to append under the reply. */
  summary?: string;
  /** Trimmed opening of the block's streamed text, for binding on first render. */
  matchText: string;
  /** Whether the block is still streaming chunks. */
  streaming?: boolean;
  /** True once `AssistantMessage` actually rendered this decoration. */
  rendered?: boolean;
  /** True once `$.ui.log` already emitted this decoration's route line as fallback. */
  routeLogged?: boolean;
  /** True once `$.ui.log` already emitted this decoration's summary as fallback. */
  summaryLogged?: boolean;
};

/** What survives in the session snapshot: only bound `requestId`s with markers. */
export type SavedDecoration = {
  id: string;
  route?: string;
  summary?: string;
};

/** Applies a decoration to an `AssistantMessage`'s markdown `text`, idempotently. */
export function decorateAssistantText(
  text: string,
  deco: Pick<MessageDecoration, "route" | "summary">,
): string {
  let out = text;
  if (deco.route && !isRouteLine(out)) {
    out = `${deco.route}${REPLY_SEPARATOR}${out}`;
  }
  if (deco.summary && !hasSummaryAtEnd(out)) {
    out = `${out}${FOOTER_SEPARATOR}${deco.summary}`;
  }
  return out;
}

/**
 * Tracks decorations for assistant text blocks across turns and re-renders.
 *
 * Each text block that should carry a route line and/or summary starts as an
 * unbound decoration keyed by its streamed text. The first `AssistantMessage`
 * render that matches it binds its `requestId`; every subsequent render
 * (including after `$.ui.invalidate("ui.render")`, scroll, resize, or
 * `/resume`) hits the `byId` map directly in O(1).
 */
export class DecorationTracker {
  private readonly byId = new Map<string, MessageDecoration>();
  private readonly list: MessageDecoration[] = [];

  /** Creates a new unbound decoration for a streamed assistant text block. */
  add(init: { route?: string; summary?: string; text?: string; streaming?: boolean }): MessageDecoration {
    const deco: MessageDecoration = {
      ...(init.route !== undefined ? { route: init.route } : {}),
      ...(init.summary !== undefined ? { summary: init.summary } : {}),
      matchText: clipMatch(init.text ?? ""),
      ...(init.streaming ? { streaming: true } : {}),
    };
    this.list.push(deco);
    this.trim();
    return deco;
  }

  /** Appends streamed text to a block's matching prefix until it reaches `MATCH_TEXT_MAX`. */
  appendText(deco: MessageDecoration, chunkText: string): void {
    if (deco.matchText.length >= MATCH_TEXT_MAX) return;
    const combined = `${deco.matchText}${chunkText}`;
    deco.matchText = clipMatch(combined);
  }

  /** Marks a block as finished streaming. */
  finishBlock(deco: MessageDecoration): void {
    delete deco.streaming;
  }

  /**
   * Finds (and binds, if unbound) the decoration for an `AssistantMessage`
   * render call. Returns null when the block carries no decoration.
   */
  resolve(input: {
    requestId: string;
    text: string;
    isFirstOfReply: boolean;
  }): MessageDecoration | null {
    const existing = this.byId.get(input.requestId);
    if (existing !== undefined) {
      existing.rendered = true;
      return existing;
    }

    const clipped = clipMatch(input.text);
    const norm = clipped.trimEnd();
    if (norm === "") return null;

    // Search newest first among unbound decorations so repeated short replies
    // ("OK") bind to the newest turn without stealing older ones.
    let best: MessageDecoration | null = null;
    let bestScore = 0;

    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i]!;
      if (d.requestId !== undefined) continue;
      if (!d.route && !d.summary) continue;
      const target = d.matchText.trimEnd();
      if (target === "") continue;

      let score = 0;
      if (norm === target) {
        score = 4;
      } else if (d.matchText.length >= MATCH_TEXT_MAX && clipped.startsWith(d.matchText)) {
        // `matchText` was clipped at MATCH_TEXT_MAX; full block starts with it.
        score = 4;
      } else if (d.streaming && (target.startsWith(norm) || norm.startsWith(target))) {
        score = 3;
      } else if (clipped.length >= MATCH_TEXT_MAX && d.matchText.startsWith(clipped)) {
        score = 3;
      }

      if (score === 0) continue;
      // Prefer blocks that agree with `isFirstOfReply` when a route line is involved.
      if (d.route && input.isFirstOfReply) score += 1;
      if (score > bestScore) {
        best = d;
        bestScore = score;
        if (score >= 5) break;
      }
    }

    if (best === null) return null;
    best.requestId = input.requestId;
    best.rendered = true;
    this.byId.set(input.requestId, best);
    this.trim();
    return best;
  }

  /** Whether `requestId` is already bound in this tracker. */
  has(requestId: string): boolean {
    return this.byId.has(requestId);
  }

  /** Serializes bound decorations for the session snapshot. */
  pack(): SavedDecoration[] {
    const out: SavedDecoration[] = [];
    for (const d of this.list) {
      if (d.requestId === undefined || (!d.route && !d.summary)) continue;
      out.push({
        id: d.requestId,
        ...(d.route !== undefined ? { route: d.route } : {}),
        ...(d.summary !== undefined ? { summary: d.summary } : {}),
      });
    }
    return out.slice(-DECORATIONS_KEPT);
  }

  /** Restores bound decorations from a session snapshot. */
  restore(saved: readonly SavedDecoration[] | undefined): void {
    this.clear();
    if (!saved) return;
    for (const item of saved.slice(-DECORATIONS_KEPT)) {
      if (!item.route && !item.summary) continue;
      const deco: MessageDecoration = {
        requestId: item.id,
        ...(item.route !== undefined ? { route: item.route } : {}),
        ...(item.summary !== undefined ? { summary: item.summary } : {}),
        matchText: "",
        rendered: true,
      };
      this.list.push(deco);
      this.byId.set(item.id, deco);
    }
  }

  clear(): void {
    this.byId.clear();
    this.list.length = 0;
  }

  private trim(): void {
    while (this.list.length > DECORATIONS_KEPT) {
      const oldest = this.list.shift();
      if (oldest?.requestId !== undefined && this.byId.get(oldest.requestId) === oldest) {
        this.byId.delete(oldest.requestId);
      }
    }
  }
}

/** Validates persisted decorations coming back from `$.store`. */
export function savedDecorationsOf(raw: unknown): SavedDecoration[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedDecoration[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id === "" || r.id.length > 256) continue;
    const route = typeof r.route === "string" && r.route.length <= 1000 ? r.route : undefined;
    const summary = typeof r.summary === "string" && r.summary.length <= 16000 ? r.summary : undefined;
    if (route === undefined && summary === undefined) continue;
    out.push({
      id: r.id,
      ...(route !== undefined ? { route } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return out.slice(-DECORATIONS_KEPT);
}

function clipMatch(text: string): string {
  const trimmed = text.trimStart();
  return trimmed.length > MATCH_TEXT_MAX ? trimmed.slice(0, MATCH_TEXT_MAX) : trimmed;
}
