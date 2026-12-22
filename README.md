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

### Enable automatic status updates

Install [Ollama](https://ollama.com/), start its local server, then run

```sh
ollama pull qwen2.5:1.5b
```

Click **Refresh** if the board was already open. Both levels of the status display use this small local model. Studio waits 2.5 seconds after changes, summarizes each changed agent or workflow step, then gives the model only those current status lines for the team headline. Active work takes priority over finished steps. Unchanged inputs are reused. Refresh explicitly regenerates the batch.

Click a role for its updates or an arrow to see both roles together. The inspector retains up to 500 changes per run, newest first. Identical consecutive text is skipped. A failed refresh keeps the last successful result and shows an error. Without Ollama the board still works, but generated updates are unavailable. Model output can misstate progress. Use acceptance checks and evidence for decisions.

## Try it in five minutes

1. **Explore the sample.** Move a task, add a pass condition and mark it pending, passed or failed. Moving unchecked work to Done asks for confirmation. Open the risk register to record evidence, create a mitigation task and advance a risk through investigation and mitigation to resolution.
2. **Choose New run → Preview.** Enter your own goal. The preview simulates agent outputs and verification using local fixtures. Approve or revise the brief, then accept the delivery or request another cycle. No repository changes are made in preview.
3. **Inspect the team.** Select a role for responsibilities and checks. Use Ctrl+K to find a task or criterion. Drag a sidebar divider to resize it and double-click to reset.
4. **Control progression.** Pause saves workflow state. Stop conditions show active time and steering limits. A red audit or a completed roadmap can stop progression at the next evaluation. Audits are manual by default. Checkpoint rewind restores workflow state and discards later workflow checkpoints. It does not undo files, model calls, risk entries or external activity.

## Connect real work

For an existing agent team, use the [activity API or MCP tools](docs/integrations.md). A stable agent ID keeps independent histories even when two workers share a model. Agents report work facts, and the local summarizer writes the visible updates. Freshness depends on incoming activity. There is no model polling loop.

The optional **Live** workflow targets a compatible T3 Code bridge. It can launch billable threads, execute a configured command and ask the delivery agent to merge a candidate. Read the [setup and limitations](docs/integrations.md) before enabling it. This adapter is experimental.

## Customize the team

Game Development is the default. Software Engineering and Research Simulation are included. Copy [the game template](templates/game-dev.json), change its unique lowercase ID and name, edit role labels, responsibilities, rubrics, presets and demo data, then restart Studio. IDs use letters, digits and hyphens. The six role keys are fixed so the workflow and relationship filters stay connected.

Copy [the workspace configuration](config/workspace.json) to `config/workspace.local.json` for personal settings. Select a `defaultTemplate`, adjust profile budgets, or change `orchestrator.models.summarizer.model` to another locally installed small model with a size tag. Use [the environment example](.env.example) for port and webhook overrides in `.env.local`. Set `STUDIO_AUTO_SUMMARY=0` for manual refresh only.

## Privacy and development

This is a single-user loopback service without authentication. Keep the port private and use trusted local software. Run data is stored unencrypted in `runs/`. It can include work facts, outputs, paths, identifiers and checkpoints. Never publish run files or private templates. Configured live providers and webhooks receive data needed for their actions. Automatic status generation calls only local Ollama.

Use `npm test` to run the Node test suite. Tests use temporary workspaces and injected model responses. No API credentials, live bridge or Ollama installation are required. Contributions should include a focused regression test and fictional examples.

[MIT license](LICENSE)
