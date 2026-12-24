# Lab mode

Work mode is for goals where you know what done looks like. Lab mode is for goals where you don't know the right answer yet, such as which rules make a believable forest valley or which model fits the data. You explore with one researcher in chat. Studio keeps the record, runs the experiments itself, and stops the lab from fooling itself.

Choose **Lab** in the New goal dialog, or have an agent call `studio_start` with `mode: "lab"`.

## How a lab runs

1. **Frame.** The researcher agrees with you what this stage is for (*now*, *done when*, *what a yes unlocks*). It also proposes two to eight criteria that every idea is judged against. You can agree to the criteria in chat, and the researcher relays your words.
2. **Gather references.** The researcher collects real data, papers and pictures before inventing rules. Each reference gets an ID, so the numbers in the model can cite it.
3. **Test the checker first.** You agree the lab check command with a click in Studio. Before any result counts, the check must sort a *lineup* correctly: real examples that must pass, and deliberately broken ones that must fail, each on the check meant to catch it. Until it does, Studio marks the check **not trusted** and nothing it reports counts.
4. **Explore.** After each real change, the researcher calls `studio_checkpoint`. Studio runs the lab check on a clean copy of that commit and keeps the numbers, the pictures, the changes since the last trusted check, and how many of the model's numbers have a source.
5. **Pick by eye.** When the numbers can't decide, the researcher calls `studio_compare` to show you two to four variants. They are labelled A to D in a random order, with no names or scores. You pick one and say why. Studio then reveals the names, and notes when your pick disagrees with the checks. Your reason becomes a *lens*: the researcher must turn it into a check plus a bad example that lacks what you saw. Studio confirms the lens only once a trusted check shows that bad example failing on that check.
6. **Milestone.** When the focus is met, the researcher calls `studio_milestone` with its claims and known gaps. Studio starts fresh reviewer threads, one per model in `models.reviewers`. With two or more reviewers, one judges the evidence and one judges whether it is ready for the next step. The researcher answers every finding: fixed (with the commit), disproved, accepted as a gap, or yours to decide. If anything was fixed, Studio waits for a trusted check that contains those commits. Then the milestone comes to you to pass or send back.

## What you control in Studio

| Control | What it does |
| --- | --- |
| **Promises** | Things that must keep holding while everything else changes, each with the way the lab check tests it. Every trusted check reports them. If one breaks, the researcher must fix it or ask you to give it up, and cannot start a milestone. |
| **Held-out set** | Seeds the researcher never sees. Only the lab check gets them, through `STUDIO_LAB_HELDOUT`, and only totals come back. Hold-out numbers that fall behind development numbers are a sign of tuning. |
| **Decided** | Every decision you make, whether you record it here, answer it in Studio or say it in chat and the researcher relays your words. You can take back anything relayed. |
| **By eye** | Your blind picks and the checks they turned into. Drop a lens if it truly can't be measured. |
| **Close the lab** | Ends the lab. The notebook stays. |

The whole notebook is at `GET /api/runs/<id>/notebook` as Markdown. It never includes the held-out seeds.

## The lab check

Configure a default command in `config/workspace.local.json`:

```json
{ "lab": { "command": "node lab/run.js" },
  "orchestrator": { "models": { "reviewers": [
    { "instanceId": "codex", "model": "gpt-5" },
    { "instanceId": "gemini", "model": "gemini-3-pro" } ] } } }
```

Studio runs the command on a clean copy of the checkpoint commit, with the same timeout and `check.include` files as Work mode. It sets three environment variables:

- `STUDIO_LAB_OUT`: a folder for pictures.
- `STUDIO_LAB_REPORT`: where to write the report.
- `STUDIO_LAB_HELDOUT`: the held-out seeds, separated by commas. It may be empty.

Exit with 0 when the run finished, whatever it found. A non-zero exit means the check itself broke. The report:

```json
{
  "lineup": [
    { "name": "real-valley", "expect": "pass", "result": "pass" },
    { "name": "flat-forest", "expect": "fail", "result": "fail", "failed": ["edges"], "target": "edges" }
  ],
  "checks": [{ "name": "edges", "dev": { "passed": 9, "total": 10 }, "heldOut": { "passed": 4, "total": 5 } }],
  "promises": [{ "id": "p1", "held": true, "value": "0 uphill steps" }],
  "constants": [{ "name": "side slope", "source": "ref1" }, { "name": "glow", "source": "taste" }],
  "pictures": [{ "path": "valley-seed7.png", "caption": "Seed 7 from above" }]
}
```

`source` is a reference ID, `taste` or `tuned`. Anything else counts as unsourced. Picture paths are relative to `STUDIO_LAB_OUT`.

## Tools

| Who | Tools |
| --- | --- |
| Researcher | `studio_next`, `studio_note`, `studio_checkpoint`, `studio_compare`, `studio_milestone`, `studio_ask`, `studio_relay`, `studio_report`, `studio_risk`, `studio_task` (scouts only), `studio_pause` |
| Reviewer | `studio_packet`, `studio_review` |

`studio_note` writes to the notebook. Its `kind` is one of focus, criteria, checker, reference, rule, candidate, finding, said (your words, quoted, optionally as a promise), lens or response (an answer to a reviewer finding). A rule can be marked *kept* only with an ablation, meaning what changed when it was removed. A finding must name its basis, such as a checkpoint ID, a reference ID or the side run it came from.

## Differences from Work mode

- A lab has no outcomes, submissions or critic for each change. Reviewers come at milestones, because a critic for every change slows exploration down.
- The focus and criteria can change as you learn. The record keeps every version.
- Only questions block the researcher. Proposals, comparisons and milestones wait for you while the researcher keeps working.

## Limits

These are the same as in Work mode. The held-out seeds sit in `run.json` on this PC and reach a command the researcher wrote, so hiding them guards against drift, not against deliberate cheating. The lab check runs with your rights, so read it before you agree to it. Reviewer independence is weaker when the researcher had to start a reviewer itself. Studio marks such reviews.
