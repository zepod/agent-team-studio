# Agent Team Studio

A local dashboard for people directing several AI agents. See what the team is doing, follow one agent over time, and decide when to review the work.

![Game development sample with a task board, team roles and status history](docs/studio.png)

## Start locally

Use Node.js 20 or newer. The dashboard has no npm dependencies or build step.

```sh
git clone https://github.com/zepod/agent-team-studio.git
cd agent-team-studio
npm start
```

Open [localhost:4321](http://127.0.0.1:4321). On Windows, double-click **Start Studio.cmd** to start the server and open the dashboard together. Your first visit creates a fictional game project. No paid agents are launched.

### Main thread reports

Studio's right sidebar shows the **Main thread**—short, plain-language reports from the top-level Director model (the primary conversation between you and the team). No local Ollama summarizer is required.

The Director posts concise checkpoint reports directly via `studio_report` (or `POST /api/runs/<id>/report`), and in live mode Studio can also sync messages directly from the bound Director thread (`POST /api/runs/<id>/sync-reports`). The banner at the top highlights the latest Director report with a one-click link to open the main thread in T3 Code.

## Try it in five minutes

1. **Explore the sample.** Move a task, add a pass condition and mark it pending, passed or failed. Moving unchecked work to Done asks for confirmation. Open the risk register to record evidence, create a mitigation task and advance a risk through investigation and mitigation to resolution.
2. **Choose New run → Preview.** Enter your own goal. The preview simulates agent outputs and verification using local fixtures. Approve or revise the brief, then accept the delivery or request another cycle. No repository changes are made in preview.
3. **Inspect the team.** Select a role for responsibilities and checks. Use Ctrl+K to find a task or criterion. Drag a sidebar divider to resize it and double-click to reset.
4. **Control progression.** Pause saves workflow state. Stop conditions show active time and steering limits. A red audit or a completed roadmap can stop progression at the next evaluation. Audits are manual by default. Checkpoint rewind restores workflow state and discards later workflow checkpoints. It does not undo files, model calls, risk entries or external activity.

## Connect real work

For an existing agent team, use the [reports API or MCP tools](docs/integrations.md). The top-level Director posts short progress reports (`studio_report`), which appear directly in the right sidebar and top banner, while workers report factual status (`studio_activity`) and update task criteria and risks. There is no summary model or polling loop.

The optional **Live** workflow targets a compatible T3 Code bridge. It can launch billable threads, execute a configured command and ask the delivery agent to merge a candidate. Read the [setup and limitations](docs/integrations.md) before enabling it. This adapter is experimental.

## Default team structure (`focused-team`)

**Focused Studio Team** is the default 4-node structure built to eliminate coordination theater, polling chatter, proxy-gaming, and sunk-cost patching:

1. **You · Lead** — Owns vision, Stage 1 falsifiers, stage unlocks, Pivot/Start-Fresh decisions, and final visual/feel judgment.
2. **Lead Builder** — One continuous AI owner (WIP = 1 active task) owning hypothesis, clean implementation, matched experiments, and whole-artifact visual/raw captures.
3. **Independent Critic** — Fresh-context adversarial AI (different model family), **event-driven only (zero polling)**. Inspects whole artifacts & trajectories, tests falsifiers, and issues `PASS`, `REVISE`, `REJECT`, or `PIVOT_RESET` via `studio_critic_verdict`.
4. **Ground Truth Harness** — Zero-token deterministic checks, matched controls, and reproducible visual/raw artifact captures.

### Hard guardrails enforced by Studio

- **Sequential Stage Gates (`1 · Core Proof` → `2 · Reliability` → `3 · Polish`)**: Studio blocks activating Stage 2/3 tasks while Stage 1 Core goal criteria remain unproven (unless explicitly overridden by the Human Lead).
- **WIP = 1 Active Focus**: Blocks activating multiple concurrent slices unless explicitly overridden.
- **Anti-Goodhart Critic Gate & Evidence Locks**: Workers/Builders cannot author, weaken, or self-prove criteria. Marking a goal criterion `proven` requires concrete whole-artifact evidence and a declared falsifier. Any Critic `PASS` lacking `wholeArtifactInspected: true` or `trajectoryVerified: true` (or flagging `proxyGamingDetected` / `foundationViable: false`) is automatically downgraded.
- **Foundation Pivot Circuit Breaker**: After 2 revision cycles without advancing a core criterion (or whenever the Critic flags `foundationViable: false`), Studio pauses with a **WAITING FOR YOU** Pivot decision (`studio_pivot`) to archive the old attempt and start clean.
- **Stage-Locked Team Briefs (`studio_brief`)**: Generates exact copy-paste charters for Lead Builder and Independent Critic threads.

Legacy 6-role templates (`game-dev`, `software-engineering`, `research-simulation`) remain supported and drop-in customizable under `templates/`.

Copy [the workspace configuration](config/workspace.json) to `config/workspace.local.json` for personal settings. Select a `defaultTemplate` or adjust profile budgets. Use [the environment example](.env.example) for port and webhook overrides in `.env.local`.

## Privacy and development

This is a single-user loopback service without authentication. Keep the port private and use trusted local software. Run data is stored unencrypted in `runs/`. It can include short director reports, work facts, outputs, paths, identifiers and checkpoints. Never publish run files or private templates. Configured live providers and webhooks receive data needed for their actions.

Use `npm test` to run the Node test suite. Tests use temporary workspaces and injected adapters. No API credentials or live bridge are required. Contributions should include a focused regression test and fictional examples.

[MIT license](LICENSE)
