# Forge

A build workflow for Claude Code. You type `/forge <what you want>` in a new or existing project. Claude interviews you until the requirements are clear, writes a spec for your approval, then plans the work and runs specialist subagents until everything is built and has passed every quality gate. A local dashboard shows what the orchestrator and each subagent are doing as it happens.

It can also review code you've already written: `/forge review` on a branch runs the same reviews and fixes on your changes, without building anything first.

## Install

You need Claude Code and Node.js 18 or newer. Clone this repository, then run this in it:

```powershell
node install.mjs
```

To update later, pull and run `node install.mjs` again. It's safe to do during a run.

Forge has been used on Windows. The code handles macOS and Linux, but they haven't been tried yet.

This copies:

- `forge/` to `~/.claude/forge/`: the CLI, hooks, scanners and dashboard.
- `skills/forge/` to `~/.claude/skills/forge/`: the `/forge` orchestrator.
- `agents/*.md` to `~/.claude/agents/`: the subagents.

It also adds hooks to `~/.claude/settings.json`, after saving a backup next to it. The hooks have to live in settings because hooks declared in a skill don't fire for tool calls made inside subagents, so they couldn't stop an implementer from writing a TODO. In sessions that haven't started a Forge run, the hooks exit straight away. That still costs about 0.2s of Node startup per hook call on Windows.

Re-run `node install.mjs` after editing anything here. To remove Forge (project `.forge/` folders are left alone):

```powershell
node install.mjs --uninstall
```

Optional tools that strengthen the security gate. Forge uses them if they are on PATH:

- `semgrep` (`pip install semgrep`) for code-pattern security scanning
- `gitleaks` (`winget install gitleaks`) for secret scanning across git history

## Use

```
/forge a CLI that syncs my Strava runs into a SQLite file
/forge add CSV export to the reports page
/forge review
/forge review develop adds rate limiting to the public API
/forge resume
```

Run it from the project folder, or from an empty folder for a new project. The dashboard opens at http://127.0.0.1:4477. Start it by hand with `node ~/.claude/forge/bin/forge.mjs dashboard`.

### The dashboard

- **Header:** the run's goal, elapsed time, agents run, reviews, fix rounds, rejected edits, and a ring showing tasks done.
- **Orchestration chart:** one lane per task plus one for the orchestrator. Every subagent is a bar coloured by role, with its review verdict at the end. Amber diamonds mark fix rounds, and a green check marks a finished task. Runs longer than 90 minutes open on the last hour and follow the live edge. Use Fit, 4h, 1h, 15m or the +/− buttons to zoom, Ctrl + scroll to zoom around the pointer, and drag the chart or click the overview strip above it to move around.
- **Right now:** what the orchestrator is doing, and each running agent's current tool call.
- **Tasks, Quality gates and Activity:** the four review badges per task, every gate's latest result with a history strip, and a filterable event log.
- **Detail panel:** click anything to see what happened inside it. Back (or Backspace) returns to where you were, and Esc closes the panel.
  - **A phase step** (Discover, Interview, Spec, Plan, Build, Verify, Done; Scope and Review in a branch review) shows:
    - what happened, in time order, with every entry clickable
    - the agents that ran
    - what the phase produced: the codebase map, the spec, the design, conventions, checks and task plan, every review file, or the final report
    - the conversation with you, for Interview and Spec
  - **An agent** shows its brief, its formatted report and every tool call it made.
  - **A task** shows its four reviews (each opens the full review file), its agents and its history.
  - **A quality gate** shows its latest output and every run.
  - **The orchestrator** shows its notes and tool calls. What it said to you at the end of each turn is in the activity log, and the final report is one click from the "Run complete" banner.

The dashboard can read only the run's planning documents and review files in `.forge/`, nothing else in the project.

It follows your system's light or dark setting; the button in the top right switches it.

To preview the dashboard without running agents, replay a recorded run. `--at` jumps part of the way in, and `--speed` compresses time:

```powershell
node ~/.claude/forge/dashboard/replay.mjs C:\path\to\project --speed 20 --at 0.4
```

Forge works best in auto permission mode, so it isn't stopped by prompts once you approve the spec.

## How a run goes

| Phase | Who | What happens |
|---|---|---|
| Discover | `forge-explorer` | Existing projects only. Maps stack, commands, conventions and the code the request touches. Writes `.forge/context.md`. |
| Interview | orchestrator + you | Rounds of questions with recommended defaults, until nothing material is ambiguous. |
| Spec | orchestrator + you | `.forge/spec.md` with numbered requirements and acceptance criteria. Nothing is built until you approve it; a hook checks that you actually replied. |
| Plan | `forge-architect`, orchestrator | Design, conventions and quality-check commands (`.forge/checks.json`). New projects are scaffolded with lint, format and tests passing. Then a task graph (`.forge/tasks.json`). |
| Build | `forge-implementer`, then `forge-tester` and the three reviewers in parallel | Per task: implement, then test, code, security and prose reviews. Any failure sends the task back for a fix round, after which all four reviews run again. After 5 rounds the task is blocked and you are asked. |
| Verify | all four reviewers | A `FINAL` review of the whole project against the whole spec. |
| Done | `forge finish` | Refuses unless every task passed every review after its last change and the full check is green. |
| Retro (optional) | `forge-retro-analyst`, orchestrator + you | You go through the code and say what Forge should do differently. See below. |

After you approve the spec, a Stop hook keeps the orchestrator working until `forge finish` succeeds. If it stops three times in a row without making progress, it hands back to you, so it can't loop forever.

## Reviewing a branch

`/forge review` reviews and fixes the changes on the branch you have checked out. Forge compares the branch with the remote's default branch, or with `main` or `master`. To compare with another branch, name it: `/forge review develop`. You can also say what the branch is for, which gives the reviewers something to check it against.

What it reviews is everything the branch changed since it split off that base: its commits, uncommitted edits and new untracked files. Code the branch didn't touch is read for context but isn't reviewed.

| Step | What happens |
|---|---|
| Discover | `forge-explorer` maps the codebase and the branch: what it seems to be for, and its changes grouped into areas. |
| Scope | The orchestrator writes down what the branch should do, with acceptance criteria, and asks you to confirm it. There's no interview. It also asks whether to commit each fix on your branch and, if you have uncommitted work, whether to commit that first so the fixes stay separate. |
| Plan | `forge-architect` records the branch's design, the conventions and the project's check commands, without designing anything new. The changes are split into review units of related files. |
| Review | Each unit goes straight to the tester and the code, security and prose reviewers, plus any specialists from retros. A failed review goes to `forge-implementer`, which fixes only what the findings ask for, and then every review runs again. |
| Verify and Done | A `FINAL` review of the whole branch with the fixes, then `forge finish`. |

The placeholder, prose and secret scans compare against the base too. Problems your branch added fail the check, and ones already on `main` don't. Forge never switches branches or pushes. The report at the end lists what was fixed, and `git diff <start commit>` shows every change Forge made (`forge status` prints the start commit).

## Retro: teaching Forge

When a run finishes, the orchestrator offers a retro. You can also start one later with `/forge retro` in the project folder.

1. `forge-retro-analyst` writes `.forge/retro.md`: a tour of the code worth reading (with `path:line` links), what the reviews kept catching, where the time went, and proposed improvements.
2. You read the code and say what you'd change, in your own words. The orchestrator turns each point into one or more of:
   - **Fix now:** a change to this project, built and reviewed in another round before the retro closes.
   - **Guidance:** a standing instruction for the implementer, tester, reviewers, architect, orchestrator or everyone. It's added to that agent's instructions every time it starts.
   - **Specialist:** a new gate, either a reviewer (read-only) or a tester (adds tests), with a brief you agree on. It runs on every task, on sensitive tasks, or on FINAL only, and a task can't be done until it passes. Good for things like performance, accessibility, API contracts or fuzzing.
   - **Check:** a command added to this project's `checks.json`.
   - **Process:** a change to how the orchestrator runs (what to ask, how to plan).
3. Each one applies to every future run (global) or to this project only. You approve the list before anything is recorded.

Global learnings live in `~/.claude/forge-learnings/` and survive reinstalls and uninstalls. Project learnings live in `.forge/learnings.json` and `.forge/specialists/` and are committed with the project. To review or undo them later:

```
node ~/.claude/forge/bin/forge.mjs learn list
node ~/.claude/forge/bin/forge.mjs learn remove G3
```

## Quality gates

| Concern | Prevention | Automated, cannot be skipped | AI review |
|---|---|---|---|
| Good code | design.md, conventions.md, clean-craft skill | lint, format, typecheck, build and tests from checks.json | `forge-code-reviewer` |
| No placeholders | agent rules | Every edit is scanned. TODO/FIXME, stubs, "not implemented", `// ...` elisions, empty or `pass` bodies, swallowed exceptions and lorem ipsum are rejected on the spot. | code reviewer looks for fake logic the scanner can't see |
| Human prose | `forge/style/STYLE.md` | Every edit is scanned against `forge/style/rules.json` (delve, leverage, seamless and so on) in comments and docs | `forge-prose-reviewer` gives exact rewrites |
| Security | security section in design.md | secret scan on every edit, `npm audit` / `pip-audit`, semgrep and gitleaks if installed; guards block reading `.env`, `git push`, force operations and writes outside the project | `forge-security-reviewer` |
| Tests that mean something | acceptance criteria per task | test command must pass | `forge-tester` checks every criterion and looks for hollow tests |

Guards that keep the process honest:

- Only the matching reviewer can record its own verdict. An implementer can't mark its work as reviewed.
- Reviewers can't finish without recording a verdict.
- Explorer and reviewers can't edit project files.
- Subagents can't move tasks or phases.
- Forge's own state files can only be changed through the CLI.
- Edits to `checks.json` or `prose-allow.txt` show up on the dashboard, so a weakened gate is visible.

In an existing project, findings that were already there when the run started are recorded in `.forge/baseline.json`. Only new ones block.

## Files in a project

```
.forge/
  spec.md design.md conventions.md context.md   kept; worth committing
  tasks.json checks.json reviews/*.md            kept
  prose-allow.txt                                optional domain words the prose scan should allow
  retro.md learnings.json specialists/*.md       from retros; kept
  state.json events.jsonl last-check.json ...    run state; git-ignored
```

## Tuning

- Banned and warned words: `forge/style/rules.json`
- Writing rules every agent follows: `forge/style/STYLE.md`
- Agent behaviour: `agents/*.md`
- The orchestration process: `skills/forge/SKILL.md`
- Fix-round cap: `forge init --max-rounds N`
- Dashboard port: set `FORGE_PORT`

## The CLI

`node ~/.claude/forge/bin/forge.mjs help` lists the commands. The orchestrator uses them to record progress. You can run `status` and `check` yourself at any time.
