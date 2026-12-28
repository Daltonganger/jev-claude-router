# jev-claude-router

A Claude Code plugin that picks the model and effort for every turn with
[Jev](https://docs.typesafe.ai), TypeSafe's decision model, and weighs each
switch against what it costs.

> **This is a fork.** It is an extended version of
> [satviksinha/jev-model-router](https://github.com/satviksinha/jev-model-router)
> by Satvik Sinha, with cost-aware routing, compaction by Jev (built on
> [tamaratran/fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction)),
> session persistence and a number of other additions. See
> [What this fork adds](#what-this-fork-adds) and [Credits](#credits).

MIT licensed ([LICENSE](LICENSE)).

## Contents

1. [How it works](#how-it-works)
2. [Quick start](#quick-start)
3. [What you see](#what-you-see)
4. [How a turn is routed](#how-a-turn-is-routed)
5. [Compaction by Jev](#compaction-by-jev)
6. [Reliability](#reliability)
7. [Commands](#commands)
8. [Configuration](#configuration)
9. [Tuning and development](#tuning-and-development)
10. [What this fork adds](#what-this-fork-adds)
11. [Credits](#credits)

---

## How it works

For every prompt you send, Jev answers two questions in one request: which
tier should handle it, and how hard that model should think. The plugin then
checks the answer against the conversation's cost and size before any request
goes out, and rewrites each model request in the turn to the result.

```
you type a prompt
      ↓
turn.start   ask Jev          →  tier: fable, effort: max
      ↓      apply the checks →  window, confidence, price, ceiling
turn.step    each request     →  model: claude-fable-5-2, effort: xhigh
      ↓
reply        > ✳️ fable · xhigh · Jev 97% · capped from max · 641ms
             …your reply…
             fable-5-2 ✓ xhigh · Jev 97% · $0.35 · 130k in (91% cached) · 2k out
```

The four tiers:

| Tier | For | Model |
| --- | --- | --- |
| `haiku` | Trivial: a lookup, a rename, a yes or no. | `claude-haiku-5-5` |
| `sonnet` | Straightforward and minor, no real decision to make. | `claude-sonnet-5-5` |
| `opus` | Plain implementation carrying some complexity. | `claude-opus-5-5` |
| `fable` | Planning, brainstorming, architecture, systematic debugging. | `claude-fable-5-2` |

Fable 5.2 requires Claude Code 2.1.321 or newer. Update the plugin and start
a new session to pick up the new default. The reply summary confirms the model
returned by the API: `fable-5-2 ✓`; an older model answering shows a mismatch.

What Jev is told each tier is for lives in `TIER_CRITERIA` in
`hooks/policy.ts`. Editing those strings is how you change the router's
judgement; nothing else needs to change.

Why the checks matter: Claude's prompt cache is per model. Moving a long
conversation to another model rewrites the whole context into that model's
cache, which at a few hundred thousand tokens costs dollars. A router that
follows every pick can cost more than it saves, so this one only switches
when the switch is worth it, and says so when it is not.

### What leaves your machine

Everything below goes to the provider you configured (TypeSafe, or the
Vercel AI Gateway), and nowhere else:

- **Each prompt you type**, up to its first 12,000 characters, to pick the
  tier and effort. A go-ahead, a named tier and the engine's nudge send
  nothing.
- **A subagent's task**, as the model wrote it, when it is spawned.
- **A finished task's one-line summary** (`Agent "reviewer" completed`)
  when `JEV_ROUTER_NOTIFY_CONTINUE=0` or there is no route to continue;
  never the task's result. A result can quote anything, so a prompt is cut
  at the first thing shaped like a task notification (`<task-notification>`
  followed by a tag), wherever it is: a prompt that quotes an example of
  one has only what comes before it graded (the model still gets all of
  it), and the same cut applies to what is kept on disk.
- **The conversation at a compaction**, as described under
  [Compaction by Jev](#compaction-by-jev); `/jev compact off` stops it.

On disk, in Claude Code's plugin store, the router keeps each session's
routing history, including the first 400 characters of each prompt, for the
last 20 sessions. It also keeps a ledger of routed turns for `/jev stats` and
your verdicts: per turn the first 200 characters of the prompt and a digest of
the whole one, the session id, the tier Jev named and the one that ran, the
decision time, tokens and cost, for 30 days and at most 1,500 turns, one store
key per day and session. `JEV_ROUTER_LEDGER=0` keeps none.

## Quick start

1. **Get a key.** A [TypeSafe API key](https://console.typesafe.ai/keys)
   (recommended; compaction by Jev needs it) or a
   [Vercel AI Gateway](https://vercel.com/dashboard) key. A gateway key only
   works on an account with a payment card on file.
2. **Add it to `~/.claude/settings.json`**, with function hooks enabled:

   ```json
   {
     "env": {
       "TYPESAFE_API_KEY": "...",
       "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1"
     }
   }
   ```

   Without `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` the plugin loads and silently
   does nothing.
3. **Install it.** Straight from GitHub, no clone needed:

   ```
   /plugin marketplace add Daltonganger/jev-claude-router
   /plugin install jev-claude-router --marketplace Daltonganger/jev-claude-router
   ```

   Or place the folder at `~/.claude/skills/jev-claude-router/` to load
   it in every session, or run `claude --plugin-dir /path/to/jev-claude-router` for
   one session.
4. **Check it.** `npm run check-jev` reports the provider and whether it
   answers. In a session, `/jev` shows the router's state.

Everything else has a working default: the confidence bar at 75%, price
checks on, a $1 upgrade limit, an effort ceiling of `xhigh`, and compaction
by Jev on.

## What you see

### The route line

Each reply opens with one line saying what ran and why:

```markdown
> ✳️ opus · high · Jev 98% · 555ms
```

The tier, the effort, Jev's confidence in the tier, and how long Jev took.
When a check changed Jev's pick, the reason is written in plain words:

| The line says | Meaning |
| --- | --- |
| `kept fable: Jev 61% on haiku, needs 75%` | Jev wanted haiku but was not sure enough to switch. |
| `kept fable: haiku costs $4.41 vs $0.13` | Moving down would have cost more than staying, cache included. |
| `kept opus: fable costs $4.06 vs $0.080, over the $1.00 limit` | Moving up would have cost more than the upgrade limit over staying. |
| `kept fable: too long for haiku (310k)` | The conversation does not fit haiku's window. |
| `haiku too long, moved up only to sonnet (Jev wanted fable)` | The running tier outgrew its window; the turn went to the cheapest tier that fits. |
| `capped from max` | Jev asked for more effort than the ceiling allows. |
| `your pick` | You named the tier in your prompt. |
| `1st request runs medium as high` | Fable runs `medium` as `high` on a conversation's first request, so that is what is sent. |
| `kept opus: Jev timed out after 1500ms` | Jev did not answer in time; the turn stayed on the tier already running. |
| `> ⚠️ not routed: <reason>` | Routing failed with nothing running to stay on; the turn ran on the session model. |

By default (`JEV_ROUTER_DISPLAY=auto`), the route line and summary are drawn on
the UI layer via `ui.render` (`AssistantMessage`), leaving the stored assistant
message untouched so Claude never sees them in its own replies (and never claims
it fabricated them). If a surface does not raise `AssistantMessage`, the router
automatically falls back to `$.ui.log` (also hidden from the model); in headless
runs (`claude -p`, with no UI surface) it falls back to inline text. Alongside
that, a short cached `prompt.context` note explains the markers to Claude for
inline turns and resumed sessions with older inline lines. Run `/jev` to see
which channel is active on your surface, or switch with `/jev display`. The
app's own model picker does not change, since the router rewrites individual
requests, not the session. In the terminal the session-mode footer also shows
the route (`jev: opus, medium effort`).

### The summary

Under each finished reply, one block reports what the API says actually
answered and what it cost at Anthropic's list price:

```
fable-5-2 ✓ xhigh · Jev 97% · $0.35 · 130k in (91% cached) · 2k out
```

`✓` means the model that answered is the one the router asked for; a
mismatch reads `opus-5 ⚠ asked fable-5-2`. `91% cached` is the share of
input read from the prompt cache.

A reply that launched background agents spans several turns and still gets
one summary, written once every agent has finished:

```
3 turns: fable, fable, fable (2 woken by tasks) · $6.16 · 7.4M in (99% cached) · 61k out
agents: Explore haiku-5-5 $0.0029, general-purpose opus-5-5 $0.36
turn 2: kept fable: haiku costs $4.41 vs $0.13
```

Lines after the first appear only when something did not run as Jev asked.

`/jev quiet` hides the line and the summary without stopping routing;
`/jev loud` brings them back.

### The cache countdown

The footer counts down, live, how long the prompt cache of the model that
answered last stays warm: `cache 59:41`, then `cache cold` once it has
expired. Claude's prompt cache is per model and lives for a fixed time from
the request that last read or wrote it, five minutes or an hour as that
write asked, and every request that hits it starts the time over. A message
sent after it has gone cold writes the whole conversation into the cache
again, at the write price.

The lifetime comes from what each response reports it wrote
(`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`); a response that
only read keeps the lifetime its model was last written with, and a write
that names none is taken at `JEV_ROUTER_CACHE_TTL`. Only the main
conversation counts: a subagent's cache is its own.

The footer is drawn in the terminal and the desktop app. On a surface
without one (the mobile apps, VS Code) the countdown is a dim row above the
prompt instead: `cache 59:41 · opus-5-5`. `/jev` lists every model still
known, the current one first: `prompt cache: opus-5-5 59:41 left (1h),
haiku-5-5 cold (5m)`. `JEV_ROUTER_CACHE_TIMER=0` turns it off.

### `/jev`

```
jev-claude-router:
  routing   on
  surface   desktop
  provider  typesafe · TYPESAFE_API_KEY is set · jev-latest
  budget    1500ms
  sticky    on, switch needs 75% (90% up past 100k)
  price     on, a downgrade has to pay, an upgrade may cost $1.00 over staying
  ceiling   xhigh (fable: medium)
  compact   on, Jev prunes tool calls · last: kept 41/87 messages, 63% smaller (12 calls kept, 9 cut, 30 dropped) · 2.1s
  session   claude-opus-5, running on fable
  cache     1h writes · 201k context · fable→haiku pays below 3k
  tiers     haiku, sonnet, opus, fable
  announce  on, a line per turn
  plan      max, every tier covered — Fable is part of Max, within a share of the weekly limit; past it, usage credits
  catalog   fetched · data from 2026-10-21
  models    fetched
  spent     $4.12 this session

  Recent turns, newest first:
     0ms  fable·medium    [task finished] Agent "Review library-sync cluster" complet…
          → fable-5-2 ✓ · $0.076 · 45k in (98% cached) · 1k out
   641ms  fable·xhigh  Jev 97%; capped from max  help me plan the architecture
          → fable-5-2 ✓ · $0.35 · 130k in (91% cached) · 2k out
   352ms  fable·low  kept fable: haiku costs $1.02 vs $0.020  what is 2+2
          → fable-5-2 ✓ · $0.034 · 47k in (99% cached) · 0k out
    12ms  not routed — gateway said HTTP 403 (customer_verification_required)
```

- `session` is the model the session runs on, and the tier that is warm.
- `cache` is the context being priced, and the size below which the
  cheapest downgrade still pays.
- `spent` is the session's total at list price, routed turns or not.
- Each turn shows the decision and its reason, then (`→`) what actually
  answered. Turns you did not type are labelled `[task finished]`,
  `[continuing]` or `[type agent]`.

## How a turn is routed

The checks run in this order. Each one can only narrow what the one before
allowed.

### 1. Your own words first

**Naming a tier.** A tier named with a routing verb (`use opus`,
`switch to fable`, `route to haiku`, `run this on sonnet`, `go with opus`)
skips Jev, runs at medium effort and shows `your pick`. The phrase has to be
said to the model: at the start of a sentence or clause, or after "please",
"just", "let's", "can you" and the like. Talk about a tier is not a route:
"search for opus docs", "should I use opus or sonnet?", "make production use
sonnet by default" and "I told you not to use haiku" are ordinary prompts, and
so is a route under a condition ("if it runs long, switch to opus",
"otherwise use opus"), or a tier naming something else ("use sonnet pricing");
"if you can, use opus" is still a request. A negation cancels the next route ("don't use haiku, use
opus" goes to opus). Pasted content, code, quoted lines, text in double
quotes (a short single-quoted phrase too) and background-task notifications are not read for this, so a pasted document that says "use
opus" as an example does not route. `JEV_ROUTER_ALLOW_OVERRIDE=0` turns this off, and a tier turned off
with `JEV_ROUTER_EXCLUDE` or `/jev tiers off` cannot be named back in.

**Opting out of a turn.** Start a prompt with `NOJEV` (any case; `no-jev`,
`@nojev` and a trailing `:` or `,` work too) and the router leaves that turn
alone: Jev is not asked, the model is not rewritten, and the session's own
model and effort answer. The route line says `not routed: you started with
NOJEV`. It counts only at the very start of the prompt, so a prompt that
mentions the word elsewhere is routed as usual. The next turn is routed again
as normal; a bare "yes" right after has nothing to continue and stays on the
session model too. The prompt, `NOJEV` included, is sent to the model as typed.

**Go-aheads.** Jev scores a bare "yes" as trivial, which is right about the
text and wrong about the work. A prompt that is only a go-ahead (`y`, `yes`,
`ok`, `sure`, `go ahead`, `continue`, `do it`, `lgtm` and similar) continues
on the previous turn's tier and effort without asking Jev.

**Wake-ups.** A turn the engine starts itself, when a background task
finishes or with its own "still working" nudge, continues the reply's route
without a Jev call, so it adds no latency and cannot switch the model under
a reply in progress. `JEV_ROUTER_NOTIFY_CONTINUE=0` asks Jev about finished
tasks anyway. Either way a finished task adds no route line to a reply that
is still open or already summarised. The engine hands the router an empty
prompt for its nudge and for a prompt with no words (an image on its own),
and the two cannot be told apart, so a words-free prompt also continues the
last route.

### 2. The window guard

A turn is never sent to a tier whose context window it does not fit. Every
tier on the ladder takes a million tokens, less 16k of headroom. (Haiku 4.5
took 200k, which is what this guard was written for; it still applies to any
tier with a smaller window.) Haiku 5.5 takes the full window, but a request
whose prompt is over 100k tokens pays its higher prices, and the cost checks
count that.
This applies whatever Jev said, and even to a tier you named: the turn stays
on the tier already running.

When the running tier is the one that no longer fits (a tier past its window less the headroom), the
turn moves up only as far as it must, to the cheapest offered tier that
fits. That holds whether Jev picked haiku again, picked a higher tier the
checks below held back, or the turn was a go-ahead. Because the running
tier cannot take the turn at all, the step itself is not held back by the
confidence bar or the price checks. With nothing known to be running, the
session model keeps the turn, since its cache is the warm one.

### 3. The confidence bar

A switch to a different tier than the one running needs Jev to be at least
75% sure. Moving **up** once the context is past 100k needs 90%, because it
rewrites the whole context into a pricier cache. The bar follows the tier
actually running, so a run of unsure picks cannot creep the session down one
turn at a time. `/jev sticky 0.6` moves the bar; `/jev sticky off` removes
it.

### 4. The price checks

- **Moving down** is priced twice: staying on the running tier with its
  cache warm, and going to the cheaper tier cold plus the rewrite to come
  back. The turn moves only if going is cheaper.
- **Moving up** writes the context into the pricier tier's cache. The move
  is held when it would cost more than `JEV_ROUTER_UPGRADE_MAX` over staying
  ($1 by default). With a typical turn that allows an upgrade up to about
  48k of context from opus to fable, 126k from sonnet to opus, and 254k from
  haiku to sonnet.

`/jev price off` turns both off, independently of the confidence bar.
`npm run measure-switch-cost` prints what a switch costs at each size.

The price follows the cache that is actually warm:

- After `claude --resume`, `/model`, or turning routing back on, the first
  turn is priced against the model that answered last.
- A turn that ran unrouted (Jev timed out) warms the session model.
- A resumed session whose cache the engine reports as expired prices staying
  as a rewrite too, until the first response writes the cache again.
- A `/model` alias names a tier, not a version: `opus` is held as Opus and a
  kept turn goes out as the engine's own Opus, but until the first response
  says which Opus answered, staying is priced at the current Opus's rates.
  `opusplan` and `default` name no single model, so nothing is held to them.
- A session on a model outside the ladder (say `claude-opus-5`) is treated
  the same way: moving it to `claude-opus-5-5` means a cold cache.
- A compaction by Jev keeps the start of the conversation verbatim, so the
  cache stays partly warm and the router keeps its hold. The engine's own
  summary compaction resets both.

### 5. Effort

A held turn still gets the effort Jev asked for on Haiku, Opus and Fable,
since effort is sent per request and costs no cache. On Sonnet an effort
change rewrites much of the cache, so the effort is held too unless Jev is
sure enough of it. (Measured on Sonnet 5, to which Claude Code sent no
effort; the hold stays for Sonnet 5.5 until it is measured there.)

Each tier has an effort ceiling, `xhigh` by default (matching the engine's
own default). A turn Jev wanted higher runs at the ceiling and says
`capped from max`. `/jev ceiling` changes it, per tier or for all of them:
`/jev ceiling xhigh` then `/jev ceiling medium fable` runs everything at
xhigh except Fable, held to medium. To drop a tier entirely instead of
capping its effort, `/jev tiers off fable` takes it out of the question
Jev is asked.

Fable 5.1 runs `medium` as `high` on the first request of a conversation,
so the router sends `high` there and says so. Only a conversation's first
request counts: after a compaction the effort asked for is the effort that
runs, and `/clear` starts a new conversation.

### 6. Subagents

Each spawned agent is routed on its own task, unless the call named a model
or is a fork. A subagent starts with an empty context, so there is no cache
to protect and no hold to the parent's tier; below 50% confidence it is left
on its default model. Agents appear in `/jev` and in the reply's summary,
never in the agent's own reply, which its parent reads as a tool result.

## Compaction by Jev

When a conversation fills its context, Claude Code compacts it into a
summary and detail is lost. With this plugin, a compaction asks Jev about
every tool call in the transcript instead — one request for a typical
conversation, split into a few (at most two in flight at once) once there
are enough calls to outgrow one request's budget: does this call still
matter, and does its full output still need to be there?

| Jev's answer | What happens |
| --- | --- |
| The output still matters | Kept exactly as it was. |
| The call matters, its output does not | Kept, with the first 300 characters of the result and a note. |
| Neither | Removed, call and result together. |

Text messages are never changed, and the first message and the six most
recent are never touched. What remains is the conversation itself, verbatim.

```
compact   on, Jev prunes tool calls · last: kept 41/87 messages, 63% smaller (12 calls kept, 9 cut, 30 dropped) · 2.1s
```

The engine's summary runs instead, and `/jev` says why, when Jev removes
less than 25%, takes longer than 8 seconds, fails, or the provider is the
Vercel gateway (which does not answer the yes/no questions this uses). A
`/compact` with instructions of its own is left to the engine's summary,
which can follow them.

What Jev sees: the conversation's text and each tool call's input (up to
1,000 characters, so a Write or Edit call's content is included). Tool
results are described only by their size and whether they errored; their
contents are never sent. Claude Code compacts ahead of time and then for
real a few messages later; the transcript is scored once.

`/jev compact off` restores the engine's summary, and `/jev off` turns
compaction by Jev off along with routing.

## Reliability

**It fails safe.** When Jev is too slow or errors, the turn stays on the
tier already running, so a hiccup never costs a cold cache and a switch
back; the line says so. With nothing running yet, or no key at all, the turn
runs exactly as it would without the plugin, and the line says why. The only cost is the
wait, capped at the timeout. Prompts are cut to their first 12,000
characters before Jev sees them.

**State survives a reload.** The routing history, spend, the tier being
held, the open reply and every `/jev` setting are saved in Claude Code's
per-plugin store (`~/.claude/plugins/store/jev-claude-router_*.json`) and restored
after an update or reload. The twenty most recently used sessions are kept.

**One copy acts.** More than one copy of the plugin can be loaded at once,
after a reload or when the app continues a conversation under a new id. The
newest copy acts and the others pass the turn through untouched: no Jev
call, no model change, no line, no summary. Within one process this is
decided in memory; across processes, by an owner record and a 60-second
claim on each turn in the store.

**Its own marks stay single.** The model sees past lines and summaries in
its own replies and can write look-alikes with invented figures. The plugin
removes a route line at the start of the model's text and a summary at its
end, as the text streams, before writing the real ones. One quoted mid-reply
is left alone.

## Commands

| Command | Effect |
| --- | --- |
| `/jev` | Status, settings and recent turns. |
| `/jev on`, `/jev off` | Turn routing (and compaction by Jev) on or off. |
| `/jev quiet`, `/jev loud` | Hide or show the route line and summary. |
| `/jev sticky`, `/jev sticky 0.6`, `/jev sticky off` | Turn the confidence bar on, set it, or turn it off. |
| `/jev price`, `/jev price on`, `/jev price off` | Show or toggle the price checks. |
| `/jev ceiling` | Show the effort ceiling. |
| `/jev ceiling xhigh`, `/jev xhigh` | Raise every tier's ceiling. |
| `/jev ceiling xhigh fable`, `/jev xhigh fable` | Raise one tier's ceiling. |
| `/jev ceiling off` | Remove every cap. |
| `/jev tiers` | Show which tiers are offered to Jev. |
| `/jev tiers off fable` | Drop one or more tiers from the question entirely. |
| `/jev tiers on fable` | Bring a dropped tier back. |
| `/jev display`, `/jev display auto\|render\|log\|inline` | Show or change how the route line and summary are drawn (`auto`: `AssistantMessage` with `ui.log` fallback; `inline`: inside the reply text). |
| `/jev compact`, `/jev compact on`, `/jev compact off` | Show or toggle compaction by Jev. |
| `/jev stats`, `/jev stats 24h`, `/jev stats 30d` | How routing went over a window (7 days by default), from the ledger: turns per tier, who decided and how fast, with several providers how often each was asked, won, lost, failed or timed out and its median answer time, unrouted turns and why, spend against the same tokens on always-sonnet and always-opus, and your verdicts. |
| `/jev right` | Agree with the tier Jev named on this chat's last routed turn (not a subagent's, not another chat's); the reply names the turn. |
| `/jev wrong opus` | Say this chat's last routed turn should have run on another tier. Verdicts collect into a test set: `npm run bench:ledger`. |

A command overrides the matching setting below for the rest of the session,
and is kept across reloads.

## Configuration

All settings go in the `env` block of `~/.claude/settings.json`.

**Provider**

| Variable | Default | Effect |
| --- | --- | --- |
| `TYPESAFE_API_KEY` | | TypeSafe direct key. |
| `AI_GATEWAY_API_KEY` | | Vercel AI Gateway key. |
| `OPENROUTER_API_KEY` | | OpenRouter key, for `JEV_ROUTER_PROVIDER=openrouter` (Jev 1.14, `https://openrouter.ai/api/v1/systemone`). |
| `COMMANDCODE_API_KEY` | | Command Code key, for `JEV_ROUTER_PROVIDER=commandcode` (the Provider API; GOAT plan and above). |
| `VLLM_SR_API_KEY` | | vLLM Semantic Router key, for `JEV_ROUTER_PROVIDER=vllm` (`https://app.vllm-sr.ai/v1/systemone`, model `vllm-sr/d3-ultra`). With no `JEV_ROUTER_PROVIDER` this key alone chooses it. For vLLM first and Jev on OpenRouter as the backup: `JEV_ROUTER_PROVIDER=vllm,openrouter`. Not Jev: its answers are read for their probabilities, and the route line names it (`d3-ultra 91%`). Not benchmarked here yet. Since 2026-12-16 the free API lives on `app.vllm-sr.ai` (`decision.vllm-sr.ai` is retired); get a free key at `https://app.vllm-sr.ai/keys`, one click, no account. Free keys are for research and evaluation, not commercial use. |
| `VLLM_SR_MODEL` | `vllm-sr/d3-ultra` | The model on that route. Use this rather than `JEV_ROUTER_JEV_MODEL`, which is Jev's id and would reach every route in a list. |
| `OPENCODEGO_MODEL` | `gemini-decision-2` | The decision model for `JEV_ROUTER_PROVIDER=opencodego`: OpenCode Go's System One endpoint (`https://opencode.ai/inference/go/systemone/v1/systemone`), asked with `OPENCODE_API_KEY` (your personal or service-account key; the subscription must be Go, Go Plus or Go Teams). The default is Google's Gemini Decision 2; others on Go are `gemini-decision-1`, `gpt-6-luna-decision`, `jev-1.16` and `jev-1.14` (`https://opencode.ai/inference/go/v1/models` lists them). Decision models count against Go's own decision allowance. For Decision 2 first and Jev on OpenRouter as the backup: `JEV_ROUTER_PROVIDER=opencodego,openrouter`. A model that is not Jev is read for its probabilities, and named on the route line (`gemini-decision-2 91%`). Not benchmarked here yet. |
| `OPENCODE_API_KEY` | | OpenCode key, for `JEV_ROUTER_PROVIDER=opencode` (Console) and `opencodego` (Go, see `OPENCODEGO_MODEL`). The Console route also needs `JEV_ROUTER_JEV_MODEL`: the router does not know its id for Jev. |
| `JEV_ROUTER_API` | `systemone` | `decisions` makes the `openrouter` route use OpenRouter's Decisions API (`/api/alpha/decisions`) instead of its System One endpoint. Same questions and answers, and it also serves the other decision models in OpenRouter's catalog: name one in `JEV_ROUTER_JEV_MODEL` (`npm run bench:run -- --catalog` lists them). A model that is not Jev is read for its probabilities only, and named on the route line (`pplx-decider-v1.2 96%`). The API is alpha. |
| `ROUTER_BASE_URL` | | Your own 2631-router server, e.g. `https://router.example:8443`. https only, any host, no login in the URL; a trailing `/v1/systemone` is dropped. Setting it alone makes `router` the provider. |
| `ROUTER_MODEL` | `router` | The model on your 2631-router server. Use this rather than `JEV_ROUTER_JEV_MODEL` when `router` is one of several providers: that one reaches them all. |
| `ROUTER_API_KEY` | | Sent to the 2631-router server and nowhere else; leave unset for a server that asks for none. |
| `JEV_ROUTER_PROVIDER` | vLLM if its key is set, else TypeSafe if its key is set, else `router` if `ROUTER_BASE_URL` is set, else the gateway | One of `typesafe` (or `direct`), `gateway` (or `vercel`), `openrouter`, `commandcode`, `opencode`, `opencodego` (or `opencode-go`), `router` (or `2631-router`, `2631`), `vllm`, or a list, e.g. `router,openrouter`: asked at once, the first named preferred (see `JEV_ROUTER_PARALLEL`). A named route without its key or URL is an error. OpenRouter, Command Code and OpenCode (Console and Go) are never chosen by their key alone, since those keys are used for other things; anything unrecognised chooses by the keys set. |
| `TYPESAFE_BASE_URL` | `https://api.typesafe.ai` | Must be https. Only `*.typesafe.ai` is accepted unless `JEV_ROUTER_ALLOW_CUSTOM_BASE=1`. A trailing `/v1/systemone` is dropped, since the router adds it. |
| `JEV_ROUTER_ALLOW_CUSTOM_BASE` | off | `1` lets `TYPESAFE_BASE_URL` name any https host. That host receives your key and prompts, so set both only in your own `~/.claude/settings.json`, and check that a project's settings do not set them. |
| `JEV_ROUTER_JEV_MODEL` | per route | Pin the model id (e.g. `jev-1.13.0` on TypeSafe direct) so confidences stay stable across releases. Defaults: `jev-latest` on TypeSafe, `typesafe/jev-1.14` on OpenRouter, `typesafe/jev-1.14.0` on Command Code, `router` for `router`. The gateway serves its own. |
| `JEV_ROUTER_TIMEOUT_MS` | `1500` | How long a turn waits for Jev, in milliseconds. At least 100 (anything less is taken for a mistake and the default used), at most 8000. |
| `JEV_ROUTER_PARALLEL` | on | With several providers in `JEV_ROUTER_PROVIDER`, ask them all at once, each with the whole budget, and take the first in list order that answers. A slow first provider then no longer spends the others' time and leaves the turn unrouted. Each provider asked is billed for its question (about $0.00003). `0` asks them one after another, the next only when one fails at once, sharing one budget, as before. |
| `JEV_ROUTER_PREFER_MS` | `300` | How long an answer from a later provider waits for an earlier one still asking, before it is taken: the list is a preference, not only a fallback. `0` takes whichever answers first. |
| `JEV_ROUTER_STAGGER_MS` | `0` | With several providers asked at once: how long each later provider waits for the ones before it to answer before it is asked too (the second after this long, the third after twice). A provider whose predecessors all failed is asked at once, and one not asked yet when an answer is taken is never asked, so a fast first provider costs one request instead of one per provider. All share one budget. `0` asks them all together. Set it from the answer times `/jev stats` shows per provider. |
| `JEV_ROUTER_LEDGER` | on | Keep a record of each routed turn in the plugin store (30 days, at most 1,500 turns) for `/jev stats` and `/jev right`/`wrong`. `0` keeps none. |

**2631-router, and a fallback.** The `router` route (aliases `2631-router`, `2631`)
talks to your own System One-compatible server at `ROUTER_BASE_URL`, sending
`ROUTER_API_KEY` only there (or no `authorization` header when unset). Because its
backend model's own `confidence` is not guaranteed to share Jev's scale, both tier
and effort confidences are derived from `probabilities`. The route line names it
(`2631-router 90%`), so a number from one model is not read as another's. A server
with a self-signed certificate needs `NODE_EXTRA_CA_CERTS` pointing at its
certificate. With a list in `JEV_ROUTER_PROVIDER` the providers share the one
budget: when the first fails at once (a refused connection, an HTTP error) the next is
asked with the time left; when it times out the budget is spent and the turn goes
unrouted. The thresholds below were tuned on Jev; they are used unchanged for
`2631-router` until measured on it. Compaction by Jev stays on TypeSafe direct,
whatever else is listed.

**Comparing decision models.** `scripts/bench` measures which model routes best on your
own prompts: `npm run bench:extract` pulls the prompts you typed out of Claude Code's
transcripts (locally, into `cases.jsonl`, which is git-ignored), `npm run bench:label`
asks you for the tier each needs (1 haiku … 4 fable), and
`OPENROUTER_API_KEY=… npm run bench:run -- --cases cases.jsonl --tiers haiku,sonnet,opus --models typesafe/jev-1.14,perplexity/pplx-decider-v1.2`
vLLM Semantic Router is a route of its own: `vllm:vllm-sr/d3-ultra` in `--models`, with
`VLLM_SR_API_KEY` set, read for its probabilities as the router reads it. So is OpenCode Go:
`opencodego:gemini-decision-2`, with `OPENCODE_API_KEY` set.
(add `router:<model>`, e.g. `router:default`, to ask your own 2631-router server too: its address is `ROUTER_BASE_URL`, its key `ROUTER_API_KEY`, and `--router-catalog` lists its models)
asks each model the router's own questions (`--tiers` limits the tiers on offer to the ones you really have: with Fable off, leave it out, or the models are asked to pick a tier you would never get) and prints, per model: how often it picks
your tier, how often too low or too high, its calibration, how many answers clear the
75% bar and how right those are, latency, and cost per thousand decisions, then your
label counts, what always saying one tier would score (and costs: a rough index against following your labels, in the `cost vs your labels` column), a confusion matrix per model and
a sign test against the first model. `npm run bench:report -- bench-results.json` prints
it all again without asking anything (`bench:bars` shows, per model, how many answers reach each confidence bar and how often those are right, and suggests one if any bar helps; `bench:bars -- --bar 0.85 results.json` tests one bar chosen beforehand on prompts that were not used to choose it); given several files (`bench:report -- a.json b.json`) it puts
their models side by side, so a model run later is compared with the earlier ones without
asking those again (same prompts, same `--tiers`). Prompts the router never sends to the model (a bare
go-ahead, an engine nudge, a tier named in the prompt) are left out. The prompts go to
OpenRouter and on to each provider.

**Trying other wording for the tiers.** What the router tells the model each tier is for
(`TIER_CRITERIA` in `hooks/policy.ts`) decides a lot. `bench:run -- --criteria a.json,b.json`
asks the same models with other wording as well, after the router's own, and lists each as
`model [a]`. A file holds `{"criteria": {"sonnet": "…"}, "instructions": "…"}`, any part of
it; a tier it does not name keeps the router's description. `scripts/bench/criteria/sonnet-wider.json`
is a starting point that has not been tried. Wording chosen on the prompts it is scored on is
flattered by them, so choose on one set and confirm on another that shares nothing with it:
`bench:extract -- --seed 2 --exclude cases.jsonl --out cases2.jsonl`. To use wording, put it in
`TIER_CRITERIA`.

**Routing**

| Variable | Default | Effect |
| --- | --- | --- |
| `JEV_ROUTER_STICKY` | on | `0` removes the confidence bar. |
| `JEV_ROUTER_STICKY_CONFIDENCE` | `0.75` | The confidence bar: `0.6`, `60` or `60%`. |
| `JEV_ROUTER_DECIDER_BARS` | | A bar for particular decision models, in place of the one above: `microsoft-decision-1=0.5,router=60%`. A key is a full model id, the id after its `/`, or a route name. For a model whose confidence is not Jev's (`bench:bars` shows where one would help), and `catalog.json` can recommend one for everyone (`bars`). A bar you set for every decider yourself keeps the catalog's out; one you name for a model is always yours; `/jev sticky` overrides all. |
| `JEV_ROUTER_WORDING` | | Other wording of the tier question for particular decision models: `microsoft-decision-1=sonnet-wider`. A key is a full model id, the id after its `/`, or a route name, as for the bars; a name is `sonnet-wider` (shipped, from `scripts/bench/criteria/`) or one the catalog adds (`wordings`, and `deciderWordings` to assign them for everyone). Yours win over the catalog's for the same key. A bar measured with one wording does not hold for another, so set the model's bar with it. `/jev` shows which model is asked with which. |
| `JEV_ROUTER_PRICE_CHECK` | on | `0` turns both price checks off. |
| `JEV_ROUTER_UPGRADE_MAX` | `1` | Dollars an upgrade may cost over staying (a plain number, `$` allowed), or `off`. |
| `JEV_ROUTER_CACHE_TTL` | `1h` | Cache lifetime used for pricing: `1h` (what Claude Code writes) or `5m`. |
| `JEV_ROUTER_CACHE_TIMER` | on | The live [cache countdown](#the-cache-countdown) in the footer; `0` turns it off. |
| `JEV_ROUTER_DISPLAY` | `auto` | How the route line and summary are shown: `auto` (renders via `AssistantMessage` so the model never sees them, falls back to `$.ui.log` if `AssistantMessage` is not raised, and `inline` in headless `-p`), `render`, `log`, or `inline`. |
| `JEV_ROUTER_CEILING` | `xhigh` | Effort ceiling: an effort for all tiers, or per tier, e.g. `fable:medium,opus:high`. |
| `JEV_ROUTER_EXCLUDE` | | Tiers not offered to Jev at session start, e.g. `fable,haiku` (commas, semicolons or spaces); `/jev tiers` toggles this per session. |
| `JEV_ROUTER_PLAN` | | `pro`, `max` or `api`: the tiers the plan does not cover are not offered, on top of `JEV_ROUTER_EXCLUDE`. Pro leaves out `fable` (an assumption, corrected in `catalog.json`), except during an offer that puts it in Pro's limits: the Fable 5.2 launch week, until 16 November 2026 23:59 PT, offers it, and a session still open when the offer ends drops it on its next turn. max and api leave out nothing. Unset offers every tier. `/jev tiers on fable` brings one back for a session. |
| `JEV_ROUTER_ALLOW_OVERRIDE` | on | `0` ignores tiers named in prompts. |
| `JEV_ROUTER_NOTIFY_CONTINUE` | on | `0` asks Jev about finished-task turns. |

**Catalog**

Model defaults, prices, windows and what each plan covers are kept in `catalog.json` in this
repo, fetched at session start and saved, so a change there reaches every
install without a new release. The built-in tables answer for anything the
catalog does not list, or when it cannot be fetched. A session start waits at
most 0.8 s for it; a slower fetch finishes in the background and is used from
the next session. A price that moved more than 4× between two copies is
reported in `/jev`.

The catalog's `defaults` maps each tier to its current model ID. These choices
apply at session start without `ANTHROPIC_API_KEY`, including on Pro and Max.
Each choice must refer to a model in the same catalog with the matching `line`,
an explicit price and a context window; invalid choices are ignored. So is a
choice older than the model the installed plugin ships for that tier: a saved
copy can predate the plugin, so the catalog moves a tier forward, never back.
Going back to an older model takes a plugin release. To roll
out a future model, add its metadata under `models` and update `defaults` on
GitHub. Existing installs pick it up when their catalog cache refreshes (six
hours by default), without a plugin release. A failed refresh uses the last
good catalog, or the built-in choices when no saved copy exists. A catalog
arriving after the startup wait updates prices but applies new model choices
from the next session, preserving the running session's cache.

| Variable | Default | Effect |
| --- | --- | --- |
| `JEV_ROUTER_CATALOG` | on | `0` makes no request and uses the built-in tables. |
| `JEV_ROUTER_CATALOG_URL` | this repo's `catalog.json` | Another catalog, e.g. your fork's. https only, and only from `raw.githubusercontent.com` unless `JEV_ROUTER_ALLOW_CUSTOM_CATALOG=1`. |
| `JEV_ROUTER_CATALOG_TTL_HOURS` | `6` | How long a saved copy is used before fetching again. |

**Model list**

With `ANTHROPIC_API_KEY` set, the router reads Anthropic's model list
(`GET https://api.anthropic.com/v1/models`, the key goes there and nowhere
else) once a day and takes from it the window of each tier's model and the
efforts it accepts: an effort the model does not take is sent as the nearest it
does. A newer active model of a tier's line becomes that tier's model only when
it has a price, in `catalog.json` or the built-in table; until then `/jev` says
it is out and the router stays on the model it has. Moving to it mid-session is
a model switch like any other, so the price check can hold it. The list is
asked at session start with the catalog and shares its 0.8 s wait; a list that
comes in later is saved for the next session and changes nothing in this one.
Without a key, the authenticated Models API is not called. The catalog still
updates model choices as described above; the API additionally discovers newer
models and supplies supported efforts when a key is available.

| Variable | Default | Effect |
| --- | --- | --- |
| `JEV_ROUTER_MODEL_SYNC` | on with a key | `0` never asks for the list. |

**Compaction**

| Variable | Default | Effect |
| --- | --- | --- |
| `JEV_ROUTER_COMPACT` | on | `0` leaves compaction to the engine's summary. |
| `JEV_ROUTER_COMPACT_TIMEOUT_MS` | `8000` | How long scoring may take. At most 8000, under the hook's 10-second budget. |
| `JEV_ROUTER_COMPACT_MIN_REDUCTION` | `0.25` | The share Jev must remove for its result to stand (`40%` works too). |

## Tuning and development

### Scripts

```
npm run check-jev              # is the configured provider serving?
npm run try-prompts            # Jev's tier, effort and confidence on sample prompts
npm run try-prompts -- "text"  # the same for one prompt
npm run measure-switch-cost    # what a switch costs at each context size
npm run bench-overhead         # engine calls and plugin time per turn, with a fake engine
npm run bench:ledger           # your /jev right and /jev wrong verdicts as a test set (cases-ledger.jsonl)
```

`try-prompts` is the tuning loop: edit `TIER_CRITERIA`, run it, check the
picks moved the way you wanted. No script prints a key.

```
  ms  tier    effort  conf  prompt
 839  haiku   low     1.00  what is 2+2
 402  haiku   medium  0.75  rename the variable foo to bar in utils.ts
 482  sonnet  medium  0.66  add a --verbose flag to the CLI
 555  opus    high    0.98  implement cursor pagination for the reports endpoint
 641  fable   xhigh   0.97  the e2e suite passes alone but fails with the others
 734  fable   xhigh   1.00  help me plan the architecture for multi-tenant billing
```

Tier and effort are separate questions and can disagree: a short question
about unfamiliar code can be trivial to route but hard to answer.

### Layout

```
hooks/register.ts   the hooks, settings, turn history, saved state, which copy acts
hooks/policy.ts     tiers, criteria, answers → model and effort, holds, the ceiling
hooks/pricing.ts    Anthropic list prices; turn cost and switch cost
hooks/status.ts     the route line, the summary, /jev, the copied-marker filter
hooks/persist.ts    session state to and from the plugin store
hooks/compactor.ts  compaction by Jev: provider, timeout, fallback, /jev line
hooks/compaction/   the vendored fast-jev-compaction scoring (MIT)
hooks/jev.ts        the Jev request, timeout and named failures
hooks/provider.ts   which backend to use, with endpoints and keys resolved
hooks/label.ts      the session-mode footer label
hooks/cachetimer.ts the prompt cache countdown: lifetimes, labels, saved marks
tests/              node:test suites; register.test.ts drives the real hooks
                    against a fake engine
scripts/            check-jev, try-prompts, measure-switch-cost, bench-overhead
```

### Working on it

```
npm run setup    # once per clone: fetch Claude Code's type definitions into
                 # .claude/types, and validate the plugin before every commit
npm run check    # typecheck, tests, plugin validate
```

GitHub Actions runs the same checks on every push and pull request
(`.github/workflows/check.yml`).

Always run `claude plugin validate`. It checks the engine's load-time rules
without executing anything. The rule that matters most: `$` may only be
passed to functions declared at the top level of the module. Breaking it
stops the module from loading, silently: every turn runs unrouted while
`tsc` and the tests still pass. The pre-commit hook runs validate for this
reason.

### Backends

| | TypeSafe direct | Vercel AI Gateway |
| --- | --- | --- |
| Endpoint | `POST https://api.typesafe.ai/v1/systemone` | `POST https://ai-gateway.vercel.sh/v1/evaluate` |
| Body | `{ model, state, questions }` | `{ model, state, questions }` (model ignored) |
| Precision | four decimal places | two decimal places |
| Question types | `choice`, `score`, `noul` | `choice`, `score` |
| Compaction by Jev | Yes | No (needs `noul`) |

## What this fork adds

The original [jev-model-router](https://github.com/satviksinha/jev-model-router)
routes each turn by Jev's tier and effort, with the route line, a per-turn
footer, `/jev`, an opt-in confidence bar, subagent routing, and both
backends. This fork keeps that design and adds:

| Area | Addition |
| --- | --- |
| Cost | Price checks on downgrades and upgrades, with a dollar limit on upgrades and a separate toggle; list prices with one-hour cache writes; pricing from the cache actually warm after resume, `/model`, an unrouted turn or an expired cache. |
| Safety | The context-window guard, with a step up only as far as needed; a higher confidence bar for upgrades past 100k; the confidence bar on by default. |
| Effort | The effort ceiling (default `xhigh`); Fable's first-request effort; the Sonnet effort hold. |
| Your words | Named tiers, with pasted, quoted and code text ignored; go-aheads; finished tasks and nudges continuing without a Jev call. |
| Compaction | Compaction by Jev, built on fast-jev-compaction. |
| Display | One summary per reply covering its turns and agents; plain-language reasons; the filter for copied lines and summaries. |
| Reliability | State saved across reloads; one copy acting however many are loaded; bounded store growth; usage records tolerated when fields are missing. |
| Tooling | `measure-switch-cost` and `bench-overhead`; a test suite of over 500 tests. |

## Credits

- **[jev-model-router](https://github.com/satviksinha/jev-model-router)** by
  [Satvik Sinha](https://github.com/satviksinha): the original plugin this
  fork is built on, and its MIT licence ([LICENSE](LICENSE)).
- **[fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction)**
  by [tamaratran](https://github.com/tamaratran): the idea of scoring every
  tool call with Jev and keeping the conversation verbatim, and the scoring
  library itself. Its `src/` (commit `e3f262a7f4d4`) is vendored under
  `hooks/compaction/`, with its MIT licence in
  [LICENSE-fast-jev-compaction](LICENSE-fast-jev-compaction) — unchanged
  apart from a batch-concurrency cap and an abort signal added in
  `compact.ts`, and cuts in `state.ts` that no longer split an emoji. This fork
  adds the wiring to its provider and settings, the toggle, the fallback
  rules, the reuse across the engine's two compaction passes, and the `/jev`
  reporting.
- **[Jev](https://docs.typesafe.ai)** by TypeSafe: the decision model behind
  every route and every compaction.
