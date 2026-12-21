import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  cacheLabel,
  cacheReport,
  cacheSummaryLine,
  cacheTimerOn,
  clockText,
  currentMark,
  leftMs,
  marksOf,
  noteCache,
  ttlOfUsage,
  withCacheLabel,
  withCacheSummary,
  type CacheMark,
} from "../hooks/cachetimer.ts";

const MIN = 60_000;

describe("prompt cache countdown", () => {
  test("the lifetime a response leaves its cache with", () => {
    assert.equal(ttlOfUsage({ ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 }, undefined, "5m"), "1h");
    assert.equal(ttlOfUsage({ ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 0 }, "1h", "1h"), "5m");
    // Both written: the shorter, as the engine counts it.
    assert.equal(ttlOfUsage({ ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 500 }, undefined, "1h"), "5m");
    // A write that names no lifetime is taken at the setting.
    assert.equal(ttlOfUsage({ cache_creation_input_tokens: 900 }, "5m", "1h"), "1h");
    // A read alone renews what the cache was written with.
    assert.equal(ttlOfUsage({ cache_read_input_tokens: 900 }, "5m", "1h"), "5m");
    assert.equal(ttlOfUsage({ cache_read_input_tokens: 900 }, undefined, "1h"), "1h");
    // No cache touched: no mark.
    assert.equal(ttlOfUsage({ cache_read_input_tokens: 0 }, "1h", "1h"), null);
    assert.equal(ttlOfUsage({ cache_read_input_tokens: Number.NaN, ephemeral_1h_input_tokens: -3 }, "1h", "1h"), null);
    // Nested under `cache_creation`, as Claude Code emits in real usage payloads.
    assert.equal(
      ttlOfUsage({ cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 0 } }, undefined, "1h"),
      "5m",
    );
    assert.equal(
      ttlOfUsage(
        { ephemeral_5m_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 400 } },
        undefined,
        "1h",
      ),
      "5m",
    );
    assert.equal(
      ttlOfUsage({ cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 400 } }, undefined, "5m"),
      "1h",
    );
    assert.equal(ttlOfUsage({ cache_creation: null, cache_creation_input_tokens: 50 }, "5m", "1h"), "1h");
  });

  test("each response sets its model's mark; other warm models stay", () => {
    let marks: readonly CacheMark[] = [];
    marks = noteCache(marks, 1_000, { model: "claude-opus-5-5", ephemeral_1h_input_tokens: 100 }, "1h");
    marks = noteCache(marks, 2_000, { model: "claude-haiku-5-5", ephemeral_5m_input_tokens: 100 }, "1h");
    assert.deepEqual(marks.map((m) => m.model), ["claude-haiku-5-5", "claude-opus-5-5"]);
    // A read on opus later renews opus at its own 1h lifetime, spelled with a date.
    marks = noteCache(marks, 3_000, { model: "claude-opus-5-5-20261101", cache_read_input_tokens: 100 }, "5m");
    assert.deepEqual(currentMark(marks), { model: "claude-opus-5-5-20261101", at: 3_000, ttl: "1h" });
    assert.equal(marks.length, 2);
    // Haiku expired by then: dropped at the next response.
    marks = noteCache(marks, 3_000 + 6 * MIN, { model: "claude-opus-5-5", cache_read_input_tokens: 1 }, "1h");
    assert.deepEqual(marks.map((m) => m.model), ["claude-opus-5-5"]);
  });

  test("a response that touched no cache, or names no model, changes nothing", () => {
    const marks: readonly CacheMark[] = [{ model: "claude-opus-5-5", at: 1, ttl: "1h" }];
    assert.equal(noteCache(marks, 5, { model: "claude-opus-5-5", cache_read_input_tokens: 0 }, "1h"), marks);
    assert.equal(noteCache(marks, 5, { model: "", cache_read_input_tokens: 5 }, "1h"), marks);
    assert.equal(noteCache(marks, Number.NaN, { model: "claude-opus-5-5", cache_read_input_tokens: 5 }, "1h"), marks);
  });

  test("the clock and the labels", () => {
    assert.equal(clockText(60 * MIN), "60:00");
    assert.equal(clockText(59 * MIN + 41_000), "59:41");
    assert.equal(clockText(4 * MIN + 2_100), "4:03");
    assert.equal(clockText(0), "0:00");
    assert.equal(clockText(-5), "0:00");

    const marks: CacheMark[] = [{ model: "claude-opus-5-5", at: 0, ttl: "5m" }];
    assert.equal(leftMs(marks[0]!, MIN), 4 * MIN);
    assert.equal(cacheLabel([], 0), null);
    assert.equal(cacheLabel(marks, MIN), "cache 4:00");
    assert.equal(cacheLabel(marks, 5 * MIN), "cache cold");
  });

  test("the footer keeps one cache label, after the others", () => {
    assert.deepEqual(withCacheLabel(["focus", "cache 4:00", "jev: opus, high effort"], "cache 3:59"), [
      "focus",
      "jev: opus, high effort",
      "cache 3:59",
    ]);
    assert.deepEqual(withCacheLabel(["cache cold", "focus"], null), ["focus"]);
    // A mode that only looks alike is left alone.
    assert.deepEqual(withCacheLabel(["cache warmup"], null), ["cache warmup"]);
  });

  test("/jev lists every model's cache, the current one first", () => {
    const marks: CacheMark[] = [
      { model: "claude-haiku-5-5", at: 0, ttl: "5m" },
      { model: "claude-opus-5-5-20261101", at: MIN, ttl: "1h" },
    ];
    assert.deepEqual(cacheReport(marks, 6 * MIN), ["opus-5-5 55:00 left (1h)", "haiku-5-5 cold (5m)"]);
    assert.deepEqual(cacheReport([], 0), []);
  });

  test("the reply summary line shows remaining time and wall-clock expiry", () => {
    assert.equal(cacheSummaryLine([], 0), null);
    const start = new Date(2026, 11, 21, 15, 20, 0).getTime();
    const marks: CacheMark[] = [{ model: "claude-opus-5-5-20261101", at: start, ttl: "1h" }];
    assert.equal(cacheSummaryLine(marks, start + 19_000), "cache: opus-5-5 59:41 left (1h, until 16:20)");
    assert.equal(cacheSummaryLine(marks, start + 60 * MIN), "cache: opus-5-5 cold (1h)");

    const block = "```\nopus-5-5 ✓ high · $0.10 · 10k in (90% cached) · 1k out\n```";
    assert.equal(
      withCacheSummary(block, "cache: opus-5-5 59:41 left (1h, until 16:20)"),
      "```\nopus-5-5 ✓ high · $0.10 · 10k in (90% cached) · 1k out\ncache: opus-5-5 59:41 left (1h, until 16:20)\n```",
    );
    assert.equal(withCacheSummary(block, null), block);
    assert.equal(withCacheSummary("plain text", "cache: x"), "plain text");
  });

  test("saved marks are checked; old snapshots have none", () => {
    assert.deepEqual(marksOf(undefined), []);
    assert.deepEqual(
      marksOf([
        { model: "claude-opus-5-5", at: 5, ttl: "1h", extra: true },
        { model: "", at: 5, ttl: "1h" },
        { model: "x", at: "5", ttl: "1h" },
        { model: "x", at: 5, ttl: "2h" },
        null,
      ]),
      [{ model: "claude-opus-5-5", at: 5, ttl: "1h" }],
    );
  });

  test("the switch", () => {
    assert.equal(cacheTimerOn(undefined), true);
    assert.equal(cacheTimerOn(""), true);
    assert.equal(cacheTimerOn("1"), true);
    for (const off of ["0", "false", "OFF", " no ", "none"]) assert.equal(cacheTimerOn(off), false);
  });
});

