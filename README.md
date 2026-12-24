# Agent Team Studio

A local workbench for getting proven work out of AI agents without babysitting them.

You agree what counts as done. **One builder** edits. **Studio** runs the agreed check on every submitted commit. **A fresh critic**, from another model family, judges the evidence without hearing the builder's side. **You** are asked only when a decision is yours.

![A goal in Studio with its outcomes, evidence and critic findings](docs/studio.png)

*Sample data.*

## Start

Needs Node.js 20 or later and Git. There is nothing to install.

- Windows: open `Start Studio.cmd`.
- Anywhere: `npm start`, then open <http://127.0.0.1:4321>.

Copy `config/workspace.json` to `config/workspace.local.json` and set your project folder, models and check command. Then connect your agents: see [Connecting agents](docs/integrations.md).

## Two modes

- **Work**, for goals where you know what done looks like. You agree outcomes, one builder makes them true, and a critic checks the proof. The rest of this page describes it.
- **Lab**, for goals where you don't know the right answer yet. You explore with one researcher in chat. Studio keeps the notebook of focus, criteria, references, rules, findings and your decisions. It runs the lab check itself, trusts it only once it sorts a lineup of good and bad examples correctly, and keeps a held-out set the researcher never sees. It also shows you variants blind and brings in reviewers from other model families at milestones. See [Lab mode](docs/lab.md).

## How a goal runs

1. **Agree.** The builder proposes one to six outcomes. Each has a check and a falsifier: what would show it only looks done. You agree, and they lock.
2. **Build.** One build task at a time. Up to three read-only scouts can look things up in parallel.
3. **Submit.** The builder names a commit and the files that show the result. Studio copies those files, so later edits cannot change what was judged, and runs the agreed command in a clean checkout of that commit.
4. **Judge.** If the check passes, Studio starts a new critic thread. It gets the outcomes, the diff and the frozen evidence. The builder's summary is held back.
5. **Decide.** Studio works out what the verdict proves. When everything holds, you accept it or send it back.

Core outcomes come first. Later ones count only once the core is proven, though one submission can prove both. Outcomes a command can settle, such as "all tests pass", can skip the critic if you agree to that. Core outcomes never can.

## What Studio enforces

| Rule | Why |
| --- | --- |
| Agents cannot mark anything proven. Studio derives it from a commit, a check and a verdict. | Teams that grade themselves pass. |
| Proof belongs to a commit. Changing a file in an outcome's scope reopens it. | Old proof does not describe new code. |
| Two rounds without new proof, or a critic who doubts the approach, stop the loop and ask you. | Patching a bad approach costs more than restarting it. |
| Only the dashboard can resume, extend, accept or change agreed outcomes. | An agent under pressure will loosen its own limits. |
| An agent may pass on your chat answer to a question or to the proposed outcomes, with your words quoted. You can take it back. Verdicts, acceptance, new commands and new folders need your click. | You should not have to leave the conversation for small answers, and "looks good" in chat is not a sign-off. |
| One process writes. If it is down, tools fail and say so. | Two writers lose work. |

**Limits.** These rules stop agents drifting, not one that is trying to deceive you: anything that can run programs on your PC could imitate the dashboard. The check command runs with your rights, so read it before you agree. Role limits, such as the critic not editing, are instructions rather than file permissions.

## When not to use it

A single agent is better for small edits and for work you can judge at a glance. For small or visual goals that still need a record, choose **I judge** instead of a critic.

## Reading the dashboard

- **The heading** says how it is going and whether it needs you.
- **Orange cards** are decisions. Every option says what it does.
- **Since you were here** lists what changed since your last visit on any device.
- **What counts as done** shows each outcome, who confirmed it, on which commit, and the evidence.
- **Team** shows whose turn it is and the last sign of life. A builder that goes quiet gets one reminder, then you are told.
- **Main thread** is where you talk to the builder. You can see when a message was read and answered.

The **⋯** menu pauses the team, opens a side thread for an idea, starts a different approach, replaces a stuck builder, puts the PC to sleep when everything is idle, and shows the address for your phone.

## Remote access

Studio listens on this PC only. To reach it elsewhere, set `HOST`, `STUDIO_ACCESS_TOKEN` and `STUDIO_ALLOWED_HOSTS` in `.env.local`, or turn on a temporary tunnel from **Open on your phone**. Every visitor that is not this PC needs the token. Use HTTPS outside your home network.

## Data

Each goal is a folder in `runs/` with one `run.json` and its evidence. Deleting moves it to `runs/archive`. Runs made by Studio 1 open as read-only records.

`npm test` runs the suite against real Git repositories and a real server.

MIT licence.
