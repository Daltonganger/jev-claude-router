# jev-claude-router

A Claude Code plugin that picks the model and effort for every turn, and weighs
each switch against what it costs.

The decision itself is not made here. The plugin asks your own router where a
prompt belongs, on a scale from light to heavy, and turns the answer into a
Claude model. Which decision model is asked, with which key, in what order, and
where the lines between the levels lie is set in one place, on the router, for
every program that uses it. What is left here is what only Claude Code knows:
your plan, the prompt cache, the prices and the context window.

> **This is a fork** of
> [satviksinha/jev-model-router](https://github.com/satviksinha/jev-model-router)
> by Satvik Sinha. MIT licensed ([LICENSE](LICENSE)). Jev, TypeSafe's decision
> model, gave it its name; whether Jev is the one asked is up to your router.

## How it works

```
you type a prompt
      ↓
turn.start   ask the router   →  level 2 of 0–3, effort high
      ↓      check it here    →  plan, window, price, effort ceiling
turn.step    each request     →  model: claude-opus-5-6, effort: high
      ↓
reply        > ✳️ opus · high · score 2.04 code · mobius-1 · 241ms
             …your reply…
             opus-5-6 ✓ high · score 2.04 code · $0.12 · 130k in (97% cached) · 2k out
```

| Level | Tier | Model | On Pro |
| --- | --- | --- | --- |
| 0 | `haiku` | `claude-haiku-5-5` | yes |
| 1 | `sonnet` | `claude-sonnet-5-6` | yes |
| 2 | `opus` | `claude-opus-5-6` | yes |
| 3 | `fable` | `claude-fable-5-2` | **never** |

**On Pro, Fable is never chosen**, since it would run on paid credits. The
router is not offered that level, `/jev tiers on fable` is refused, and "use
fable" in a prompt or a subagent that names a Fable model gets Opus, the
heaviest tier the plan covers. Pro is also what an unset `JEV_ROUTER_PLAN`
means. The one way left is your own: a Fable you choose with `/model` still
answers a turn the plugin leaves alone.

**When Anthropic includes Fable in Pro for a while**, set the last day of that
offer on the router. Every machine uses it from its next prompt, and stops by
itself after that day. `/jev` shows it in the plan line.

## Quick start

1. **Have a router** that answers `POST /v1/decide` ([below](#the-router)).
2. **Add it to `~/.claude/settings.json`**, with function hooks enabled:

   ```json
   {
     "env": {
       "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1",
       "ROUTER_BASE_URL": "https://router.example",
       "ROUTER_API_KEY": "...",
       "JEV_ROUTER_PLAN": "pro"
     }
   }
   ```

   Without `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` the plugin loads and silently
   does nothing.
3. **Install it, once.** Through your claude.ai plugins it follows you to every
   machine you are signed in on. Or from GitHub:

   ```
   /plugin marketplace add Daltonganger/jev-claude-router
   /plugin install jev-claude-router --marketplace Daltonganger/jev-claude-router
   ```

   Not both: two copies are two versions to keep up to date. Settings do not
   travel with the plugin; each machine needs step 2.
4. **Check it.** `/jev` shows whether the router is set up, and the last turns.

## Settings

All of them go in `env` in `settings.json`. Only the first two are required.

| Variable | Default | What it does |
| --- | --- | --- |
| `ROUTER_BASE_URL` | | Your router's address. https only. |
| `ROUTER_API_KEY` | | Its key. Sent to that address and nowhere else. |
| `JEV_ROUTER_PLAN` | `pro` | `pro`, `max` or `api`. On Pro, Fable is never chosen. |
| `JEV_ROUTER_EXCLUDE` | | Tiers not to use, e.g. `haiku`. |
| `JEV_ROUTER_CEILING` | `xhigh` | The most effort: one for all, or per tier (`opus:high,fable:medium`). |
| `JEV_ROUTER_PRICE_CHECK` | on | `0` turns off the price checks. |
| `JEV_ROUTER_UPGRADE_MAX` | `1` | The dollars an upgrade may cost over staying; `off` for no limit. |
| `JEV_ROUTER_CACHE_TTL` | `1h` | Which prompt cache Claude Code writes: `1h` or `5m`. |
| `JEV_ROUTER_CACHE_TIMER` | on | `0` hides the countdown of the prompt cache. |
| `JEV_ROUTER_DISPLAY` | `auto` | How the line and the summary are drawn: `auto`, `render`, `log` or `inline`. |
| `JEV_ROUTER_ALLOW_OVERRIDE` | on | `0` ignores a tier named in a prompt. |

## Commands

| Command | Effect |
| --- | --- |
| `/jev` | Status, settings and recent turns. |
| `/jev on`, `/jev off` | Turn routing on or off. |
| `/jev quiet`, `/jev loud` | Hide or show the route line and the summary. |
| `/jev tiers`, `/jev tiers off haiku`, `/jev tiers on haiku` | Show, drop or bring back tiers. |
| `/jev ceiling`, `/jev ceiling xhigh`, `/jev ceiling medium fable` | Show or set the effort ceiling; `/jev xhigh` is short for it, `/jev ceiling off` lifts it. |
| `/jev price`, `/jev price on`, `/jev price off` | Show or toggle the price checks. |
| `/jev display`, `/jev display auto` | Show or change how the line and the summary are drawn. |

A command overrides the matching setting for the rest of the session, and is
kept across reloads. How prompts are judged, the history of decisions and your
verdicts on them are on the router, not here.

## How a turn is routed

Each step can only narrow what the one before allowed.

1. **Your own words.** `use opus`, `switch to sonnet` and the like, said to the
   model, skip the router and run at medium effort (`your pick`). Pasted text,
   code and quotes are not read for this. A prompt that starts with `NOJEV` is
   left alone for one turn: the session's own model answers.
2. **The router.** It gets the prompt, the levels it may choose from, and what
   the conversation runs on now, so a short "yes" stays with the work it
   answers. A finished background task or the engine's own nudge asks nothing
   and continues as the turn before it.
3. **The window.** A turn never goes to a tier it does not fit. If the running
   tier is outgrown, the turn moves up only as far as it must.
4. **The price.** Claude's prompt cache is per model, so moving a long
   conversation rewrites all of it. Moving down has to be cheaper than staying,
   the way back included. Moving up may cost at most `JEV_ROUTER_UPGRADE_MAX`
   over staying. The model is held, not the effort: effort goes with each
   request. `npm run measure-switch-cost` prints the sums.
5. **The effort ceiling.** What was asked for above it runs at the ceiling.

**Subagents** are routed on their own task when they start, unless the call
named a model your plan covers. They start with an empty cache, so nothing is
held.

**When the router does not answer** within three seconds, the turn stays on the
tier already running, and the line says why. With nothing running yet it is as if the
plugin were not there.

## What you see

Each reply opens with what ran and why, and closes with what the API says
answered and what that cost at list price. When a turn did not simply follow
its score, the line says so in words:

| The line says | Meaning |
| --- | --- |
| `stayed on opus: short follow-up` | The router kept the conversation where it was. |
| `kept fable: haiku costs $4.41 vs $0.13` | Moving would have cost more than staying, cache included. |
| `kept opus: too long for haiku (310k)` | The conversation does not fit the other tier. |
| `capped from max` | More effort was asked for than the ceiling allows. |
| `your pick` | You named the tier in your prompt. |
| `you picked fable, not in your plan` | It ran on the heaviest tier your plan covers. |
| `no score: timed out after 3000ms` | The router did not answer; the turn stayed where it was. |
| `> ⚠️ not routed: <reason>` | Nothing to stay on either: the session model answered. |
| `opus-5-5 ⚠ asked opus-5-6` | Another model answered than was asked for. |

The line and the summary are drawn beside the message, so Claude does not read
them back in its own replies. Where a surface cannot do that they go to the log,
and in headless runs into the text. The footer counts down how long the prompt
cache stays warm (`cache 59:41`).

## What leaves your machine

To the router you configured, and nowhere else: each prompt you type and the
task of each subagent, with the tier and effort the conversation runs on. Not
sent: a finished task's result, the conversation itself, and prompts that start
with `NOJEV` or name a tier. What the router sends on to a decision model is the
router's affair.

On disk, in Claude Code's plugin store, the plugin keeps the state of the last
20 sessions: settings changed with `/jev`, spend, and recent turns with the
first 400 characters of each prompt.

## The router

Any server will do that answers this request over https:

```
POST /v1/decide
Authorization: Bearer <ROUTER_API_KEY>

{ "text": "fix the flaky login test", "levels": [0, 1, 2], "offer_levels": [3],
  "previous": 1, "previous_effort": "medium", "client": "Claude Code" }
```

```json
{ "level": 2, "score": 2.04, "domain": "code", "effort": "high",
  "held": null, "decider": "mobius-1", "failed": null, "ms": 212, "offer": null }
```

`level` is one of `levels`. `offer_levels` are the ones your plan covers only
during an offer: they count while `offer` names its last day (`2027-01-16`, UTC)
and not otherwise. `previous` is what the conversation runs on, absent
at its start. `held` says in a few words why the conversation stays although
its score falls elsewhere. `failed` says why no decision model answered; `level`
is then where the conversation was.

## Development

```
npm run setup                # once per clone: Claude Code's types, and a pre-commit hook
npm run check                # typecheck, tests, plugin validate
npm run measure-switch-cost  # what a switch costs at each context size
npm run bench-overhead       # engine calls and plugin time per turn, with a fake engine
```

```
hooks/register.ts    the hooks, settings, turn history, saved state, which copy acts
hooks/router.ts      the request to the router and its answer
hooks/policy.ts      tiers and plans, levels → model and effort, holds, the ceiling
hooks/pricing.ts     Anthropic list prices; what a turn and a switch cost
hooks/status.ts      the route line, the summary, /jev, the filter for copied lines
hooks/persist.ts     session state to and from the plugin store
hooks/cachetimer.ts  the prompt cache countdown
hooks/label.ts       the footer label
```

**A new Claude model** is two tables: `MODEL_OF` in `hooks/policy.ts` and
`PRICE` in `hooks/pricing.ts`.

Always run `claude plugin validate`, as `npm run check` and the pre-commit hook
do. `$` may only be passed to functions declared at the top level of the
module; breaking that stops the module from loading, silently, while the
typecheck and the tests still pass.

## Credits

**[jev-model-router](https://github.com/satviksinha/jev-model-router)** by
[Satvik Sinha](https://github.com/satviksinha): the plugin this fork is built
on, and its MIT licence.
