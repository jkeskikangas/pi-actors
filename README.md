# pi-actors

Subagents for [pi](https://pi.dev), built like Erlang processes. An agent spawns children, each with a fresh context or a fork of its own conversation, on any model. It messages them, stops them, resumes them, and gets their reports pushed back. The tree survives reloads, crashes and broker restarts.

```
pi install npm:pi-actors
```

## Why pi-actors

- **A supervision tree.** Every agent has a parent. When an agent ends, its parent is told once, with the reason. When a parent is gone for good, its children are stopped, and theirs: nothing runs and spends tokens unseen.
- **Nothing lost, nothing twice.** Your session can reload, the terminal can close, the coordinating broker can crash. Children keep running, and every message is acted on exactly once.
- **No polling.** Reports and messages arrive in the conversation by themselves. An agent waiting on children ends its turn and is woken up.
- **Any model, fresh or forked.** Each child picks its model, thinking level and fast mode, a working directory (a git worktree, say), a timeout, and whether it starts fresh or with a copy of the parent's conversation.
- **Three small tools.** `spawn`, `send` and `stop`, about 700 tokens of context.
- **See what every agent is doing.** A live panel shows each agent's current tool or thinking, model, and elapsed time.
- **Bounded disk use.** Transcripts and logs are kept for debugging, then pruned by age and by a total size budget.
- **Checked, not just tested.** The protocol is specified in [Quint](https://quint-lang.org) and model-checked against crashes, reloads, retries and restarts. Injected bugs are caught every time.

## Tools

| Tool | What it does |
|---|---|
| `spawn{task, name?, model?, thinking?, fast?, fork?, cwd?, pane?, timeout_minutes?, resume?}` | Starts a child and returns its id at once. `fork: true` gives it a copy of this conversation. `timeout_minutes` stops it after that long. `resume: "<id>"` restarts an ended child with its conversation. `pane: true` runs it in a visible herdr, tmux or Rex pane. |
| `send{to, text?, reply_to?, urgent?, interrupt?}` | Messages any live agent in the tree, or `"parent"`. `reply_to` answers a message; `urgent` steers before the next turn without cancelling tools. `interrupt: true` requests cancellation of a connected descendant's current run without ending its session, then delivers `text` if supplied. Omit `text` (or use an empty string) to interrupt without a follow-up. |
| `stop{id}` | Stops a descendant and its children. |

What arrives by itself:

- **Reports:** a child's final answer each time it finishes a piece of work (over 16K characters, cut, naming the session file with the full text). The child then waits; another `send` continues it.
- **Messages and answers** from other agents.
- **End notices:** a child that crashed, timed out or was lost is reported once, with the reason.

Each delivery shows as one dim line, such as `⇢ report from backend`, and expands to the full text.

`fast: true` uses the provider's fast mode, at a higher price: `speed: "fast"` on the Anthropic Messages API, `service_tier: "priority"` on OpenAI. A model known not to support it is rejected at spawn.

## The agents panel

Below the editor: `pi-actors · 2 live (1 active)`, or `pi-actors · 2 active` when every live agent is working. Press **↓ on an empty editor**, or run `/actors`, to open the panel.

```
❯ ● coord  thinking · 14m/20m · gpt-6.2-sol/low/fast
    ● coord.api  bash: cargo test -p emit · 3m · opus-5-5
    ▸ 20 stopped
  ◦ docs  idle · 41m · sonnet-5 · pane
  ▸ 4 ended
```

- **Live agents first**, in tree order: what they are doing (`idle`, `thinking`, or the running tool), elapsed time (against `timeout_minutes` when set), and model/thinking/fast as resolved, inherited ones included. Idle agents are dim, with a hollow mark.
- **Stopped children of a running agent fold under it** (`▸ 20 stopped`): that agent may still resume them, so only it can clear them.
- **Ended agents fold into one row** (`▸ 4 ended`); their transcripts stay readable until cleared.
- **Enter** unfolds a row, or opens an agent's transcript full screen, rendered the way pi renders your session. `e` or ctrl+o expands tool output; esc goes back.
- **`x`** clears an ended agent with its ended children, or, on the `ended` row, all of them. **`f`** jumps to an agent's pane.

## Panes (optional)

Inside [herdr](https://herdr.dev), tmux or Rex, `pane: true` puts a child in its own pane, where you can watch it and talk to it. Elsewhere, `pane: true` fails with a clear message; everything else works in a plain terminal.

## Commands

- **`/actors`** opens the panel (without a TUI, it prints the tree).
- **`/actors stop <id>`** stops one agent; **`/actors stop`** stops the whole tree.
- **`/actors clear`** removes every ended agent and runs the retention sweep.
- **`/new`** stops the tree. `/resume`, `/fork` and reloads keep it running.

## Settings

`~/.pi/agent/pi-actors.json`:

```json
{
  "maxDepth": 2,
  "maxSpawns": 50,
  "keepFinishedDays": 7,
  "maxStateMB": 2048,
  "maxLogMB": 4,
  "brokerDownMinutes": 30
}
```

- **`maxDepth`:** levels of children allowed below you.
- **`maxSpawns`:** agents running at once below you. One that ends frees its place. An agent can set lower limits for its children, never higher.
- **`keepFinishedDays`:** how long a finished tree keeps its event log and transcripts.
- **`maxStateMB`:** budget for all of `~/.pi/agent/actors`. Over it, the oldest finished trees go first, whatever their age.
- **`maxLogMB`:** a broker or keeper log over this size keeps its newest half in `<log>.1` and starts over.
- **`brokerDownMinutes`:** how long children keep running while their broker is gone and cannot be restarted; then they stop.

## Retention

A sweep runs when a session connects to a tree, when a broker starts, and on `/actors clear`. It prunes finished trees past `keepFinishedDays`, then the oldest finished trees while the state directory is over `maxStateMB`; rotates oversized logs; and removes runtime snapshots no tree uses and leftover files of dead sessions. A running tree is never pruned. A pruned tree keeps a tiny marker so it is never restarted as an empty tree.

## How it works

One small broker process coordinates each tree. Every change is written to disk before it is confirmed, so a crashed broker restarts exactly where it was. Each headless child is watched by a tiny keeper, which keeps it alive across broker restarts and relaunches a broker that died. Each tree runs from its own snapshot of this extension's code, so updating pi mid-run never mixes versions.

Design (`designs/pi-actors.md`), spec (`specs/pi-actors.md`) and formal models (`model/`) are in the repository.

## Requirements

- pi 1.0 or newer on Node 22.18 or newer.
- Optional: herdr 0.9+, tmux 3.2+ or Rex for panes.

## Development

```
npm install
npm test            # unit, property, broker and extension tests (no model calls)
npm run typecheck
npm run test:live   # real pi with a scripted model
npm run model       # Quint models: scenarios, simulation, injected bugs
```
