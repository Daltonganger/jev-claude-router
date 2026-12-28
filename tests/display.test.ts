import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  decorateAssistantText,
  DecorationTracker,
  DECORATIONS_KEPT,
  displayCommand,
  displayModeOf,
  displayStatusText,
  logLineOfRoute,
  logLineOfSummary,
  ROUTER_CONTEXT_NAME,
  ROUTER_CONTEXT_TEXT,
  savedDecorationsOf,
  withRouterContext,
} from "../hooks/display.ts";

describe("displayModeOf and displayCommand", () => {
  test("defaults to auto and accepts auto, render, log, inline", () => {
    assert.equal(displayModeOf(undefined), "auto");
    assert.equal(displayModeOf(""), "auto");
    assert.equal(displayModeOf("nonsense"), "auto");
    assert.equal(displayModeOf("RENDER"), "render");
    assert.equal(displayModeOf(" log "), "log");
    assert.equal(displayModeOf("inline"), "inline");
    assert.equal(displayModeOf("auto"), "auto");
  });

  test("displayCommand reports, switches, and rejects unknown values", () => {
    assert.match(displayCommand("", "auto").text, /Display mode: auto/);
    const log = displayCommand("log", "auto");
    assert.equal(log.mode, "log");
    assert.match(log.text, /ui\.log/);
    const bad = displayCommand("magic", "render");
    assert.equal(bad.mode, "render");
    assert.match(bad.text, /is not a display mode/);
  });

  test("displayStatusText describes each active channel clearly", () => {
    assert.match(
      displayStatusText({ mode: "auto", renderedSurfaces: ["orca"], fallbackToLog: false, surface: "orca" }),
      /AssistantMessage \(orca\)/,
    );
    assert.match(
      displayStatusText({ mode: "auto", renderedSurfaces: [], fallbackToLog: true, surface: "orca" }),
      /ui\.log fallback \(AssistantMessage not raised on orca\)/,
    );
    assert.match(
      displayStatusText({ mode: "auto", renderedSurfaces: [], fallbackToLog: false, surface: null }),
      /inline \(no UI surface\)/,
    );
    assert.match(
      displayStatusText({ mode: "inline", renderedSurfaces: [], fallbackToLog: false, surface: "desktop" }),
      /inline in reply/,
    );
  });
});

describe("withRouterContext", () => {
  test("appends once when active, replaces an earlier copy, and strips when inactive", () => {
    const base = [{ name: "claudeMd", text: "project rules" }];
    const added = withRouterContext(base, true);
    assert.equal(added.length, 2);
    assert.deepEqual(added[1], { name: ROUTER_CONTEXT_NAME, text: ROUTER_CONTEXT_TEXT });

    const again = withRouterContext(added, true);
    assert.equal(again.length, 2, "never duplicates the block");

    const removed = withRouterContext(added, false);
    assert.deepEqual(removed, base);
  });
});

describe("decorateAssistantText and log formatting", () => {
  const route = "> ✳️ opus · high · Jev 94% · 348ms";
  const summary = "```\nopus-5-6 ✓ high · Jev 94% · $0.05 · 10k in (90% cached) · 3k out\n```";

  test("prepends route and appends summary idempotently", () => {
    const once = decorateAssistantText("Hello.", { route, summary });
    assert.equal(once, `${route}\n\n---\n\nHello.\n\n${summary}`);
    assert.equal(decorateAssistantText(once, { route, summary }), once, "does not double on re-render");
  });

  test("formats plain lines for $.ui.log without markdown blockquote or fences", () => {
    assert.equal(logLineOfRoute(route), "✳️ opus · high · Jev 94% · 348ms");
    assert.equal(logLineOfSummary(summary), "opus-5-6 ✓ high · Jev 94% · $0.05 · 10k in (90% cached) · 3k out");
  });
});

describe("DecorationTracker", () => {
  const route1 = "> ✳️ opus · high · Jev 91% · 300ms";
  const route2 = "> ✳️ sonnet · medium · Jev 88% · 200ms";
  const summary1 = "```\nopus-5-6 ✓ high · $0.05 · 10k in (90% cached) · 1k out\n```";

  test("binds by streaming/trimmed text, then resolves by requestId on re-render and after summary update", () => {
    const tracker = new DecorationTracker();
    const d = tracker.add({ route: route1, text: "\n\nHello", streaming: true });
    tracker.appendText(d, " world!\n");

    const first = tracker.resolve({ requestId: "msg-1", text: "Hello world!", isFirstOfReply: true });
    assert.equal(first, d);
    assert.equal(tracker.has("msg-1"), true);

    // Summary arrives later; same requestId resolves in O(1) even if text differs slightly.
    d.summary = summary1;
    tracker.finishBlock(d);
    const second = tracker.resolve({ requestId: "msg-1", text: "Hello world!", isFirstOfReply: true });
    assert.equal(second?.summary, summary1);
  });

  test("duplicate short replies stay bound to their own requestId", () => {
    const tracker = new DecorationTracker();
    const d1 = tracker.add({ route: route1, text: "OK" });
    assert.equal(tracker.resolve({ requestId: "msg-1", text: "OK", isFirstOfReply: true }), d1);

    const d2 = tracker.add({ route: route2, text: "OK" });
    assert.equal(tracker.resolve({ requestId: "msg-2", text: "OK", isFirstOfReply: true }), d2);
    assert.equal(tracker.resolve({ requestId: "msg-1", text: "OK", isFirstOfReply: true }), d1);
  });

  test("packs and restores bound decorations and validates corrupt entries", () => {
    const tracker = new DecorationTracker();
    const d = tracker.add({ route: route1, summary: summary1, text: "Answer." });
    tracker.resolve({ requestId: "msg-42", text: "Answer.", isFirstOfReply: true });
    // Unbound decoration is not persisted.
    tracker.add({ route: route2, text: "Never rendered" });

    const packed = tracker.pack();
    assert.deepEqual(packed, [{ id: "msg-42", route: route1, summary: summary1 }]);

    const restored = new DecorationTracker();
    restored.restore(savedDecorationsOf([...packed, { id: "" }, { id: "no-fields" }, "bad"]));
    assert.equal(restored.has("msg-42"), true);
    const found = restored.resolve({ requestId: "msg-42", text: "Answer.", isFirstOfReply: true });
    assert.equal(found?.route, route1);
    assert.equal(found?.summary, summary1);
    void d;
  });

  test("caps stored decorations at DECORATIONS_KEPT", () => {
    const tracker = new DecorationTracker();
    for (let i = 0; i < DECORATIONS_KEPT + 10; i++) {
      tracker.add({ route: route1, text: `Reply ${i}` });
      tracker.resolve({ requestId: `msg-${i}`, text: `Reply ${i}`, isFirstOfReply: true });
    }
    assert.equal(tracker.pack().length, DECORATIONS_KEPT);
    assert.equal(tracker.has("msg-0"), false);
    assert.equal(tracker.has(`msg-${DECORATIONS_KEPT + 9}`), true);
  });
});
