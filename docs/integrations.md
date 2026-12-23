# Connecting a team

## Agent reports

Start Studio, choose **New run → Connected board**, and enter a name and goal. This mode tracks an existing team without starting the implementation workflow. Run `GET /api/runs` on the local server or call `studio_status` to find the run ID. A script can create the same board with `POST /api/runs/import-live` and a JSON object containing `title`, `goal` and `templateId`.

From Node.js, replace the run ID and send a factual update when work changes.

```js
const runId = "YOUR_RUN_ID";
const response = await fetch("http://127.0.0.1:4321/api/runs/" + runId + "/activity", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    id: "worker-1",
    model: "your-model-name",
    role: "worker",
    state: "running",
    work: "Checking controller input after reconnecting during a pause."
  })
});
if (!response.ok) throw Error(await response.text());
```

Reuse the ID for each report from that agent. Use letters, digits, hyphens or underscores, up to 60 characters. Choose a role of `thinking`, `consolidator`, `worker` or `auditor`. Valid states are `running`, `waiting`, `blocked` and `finished`. Send a final update when an agent finishes. Facts are limited to 600 characters. Keep credentials, chat logs and sensitive material out of reports.

The latest fact per agent is stored locally for role cards. The top-level Director posts short checkpoint reports directly via `POST /api/runs/<id>/report` (or MCP `studio_report`) with `{ text, headline?, author?, model? }`, which populate Studio's top banner and right sidebar (`directorReports`). When a live Director thread is bound (`context.controlThreadId`), Studio can also sync messages directly via `POST /api/runs/<id>/sync-reports`. No local summarizer model is needed.

## MCP

Keep the dashboard running. Register a stdio server with your client using a command of `node` and the absolute path to `src/mcp-server.mjs` as its sole argument. Use this example as a starting point.

```json
{
  "mcpServers": {
    "team-studio": {
      "command": "node",
      "args": ["/absolute/path/to/agent-team-studio/src/mcp-server.mjs"],
      "env": { "STUDIO_API_URL": "http://127.0.0.1:4321" }
    }
  }
}
```

Ask agents to use `studio_status` to discover the board, `studio_report` for short progress reports from the top-level Director thread, and `studio_activity` for worker facts. Other tools include `studio_update_backlog`, `studio_update_risk`, `studio_link_thread`, `studio_reconcile`, and `studio_health_audit`. Always provide the intended run ID. A client with tool access can also approve gates and control workflows. Use trusted clients only. Some tools can write directly to local run files when the HTTP server is unavailable. Avoid concurrent writers.

## Experimental T3 Code workflow

The bundled T3 adapter requires a compatible active parent turn with the bridge environment variables `T3_ACP_MCP_CALL`, `T3_ACP_MCP_NODE`, `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`. Opening a normal terminal alone is insufficient. Never copy bridge credentials into the repository. The bridge must allow thread launch, read, wait and messaging. Instance IDs, model options and supported operations depend on your installation.

1. Copy `config/workspace.json` to `config/workspace.local.json`. Set an absolute `repoPath`, the target project's `orchestrator.projectId`, `environmentId`, `baseBranch` and available model instance IDs. Review profile overrides as well. Model names in the sample are illustrative.
2. Set `harness.verifyCommand` to a trusted command that returns zero on success, such as `npm test`. The command runs under your account in the candidate Git worktree. The candidate must be committed with a full commit ID and remain checked out in a separate clean worktree. Missing verification fails closed.
3. Start the server in the bridge environment. Rehearse in Preview. Select Live only for a trusted project where you authorize agent edits and delivery. Review the brief before approval. The delivery agent is instructed to merge before final human review. Role boundaries are prompt instructions, not filesystem restrictions.
4. An optional `STUDIO_WEBHOOK_URL` in `.env.local` receives JSON for control, thinking and audit requests. Supply your own trusted handler. If your scheduler discards the body, use `studio_pop_webhook_action` once per trigger. Deduplicate using the action ID, check current state and reject stale requests. Return audit results with `studio_record_health_audit`. Delivery of a request does not verify execution.

For an existing thread, the import endpoint also accepts `attachedThreadId`, `attachedNodeId` set to `loops`, and `nodes.loops.status` set to `running`. The adapter reads the attached thread periodically and uses recent excerpts in memory to generate updates. It does not import the chat into the status timeline. Use explicit activity reports for other threads. Imported boards never launch subsequent workflow steps automatically.

**Pause limits.** Studio suspends its own progression. In-flight model calls can finish. Independently running agents and schedules require external coordination. An unbound connected board can still receive reports while paused. Checkpoint rewind cannot reverse side effects. Keep the service on loopback. Do not expose it through a public proxy.
