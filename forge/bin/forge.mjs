#!/usr/bin/env node
// Forge state and gate CLI. The orchestrator and its subagents call this to record progress;
// every call also emits an event for the live dashboard.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  FORGE_HOME, DASHBOARD_PORT, forgeDir, findProjectRoot, readJson, writeJson, emit,
  registerProject, walkFiles, truncate,
} from '../lib/util.mjs';
import { writeBaseline, scanFile, newFindings } from '../lib/scan.mjs';
import { runChecks, formatReport, detectChecks } from '../lib/checks.mjs';
import { isGitRepo, resolveBase, inspectBranch, olderTextFor, describeBranch } from '../lib/review.mjs';
import {
  BASE_REVIEWS, LEARN_KINDS, AUDIENCES, WHEN, SPECIALIST_NAME, SPECIALIST_AGENT, LEARN_HOME,
  loadLearnings, addLearning, removeLearning, specialists, reviewKindsFor, reviewerFor, briefDir,
  guidanceFor, processNotes, describeLearning,
} from '../lib/learn.mjs';

const PHASES = ['discover', 'interview', 'spec', 'plan', 'build', 'verify', 'done', 'retro'];
const GITIGNORE = ['events.jsonl', 'state.json', 'last-check.json', 'last-edit', 'last-user-input', 'hooks-alive', 'report-captured', 'transcripts.json', 'check-output/', 'check.lock/', 'stop.json', 'agents.json', '*.lock', '*.tmp', 'history/'].join('\n');

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opts[key] = true;
      else {
        opts[key] = next;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, opts };
}

function fail(msg, code = 1) {
  process.stderr.write(`forge: ${msg}\n`);
  process.exit(code);
}

function requireRoot() {
  const root = findProjectRoot(process.cwd());
  if (!root) fail('no Forge run here. Run `forge init` in the project folder first.');
  ensureGitignore(root);
  return root;
}

// Runs started by an older Forge have an older ignore list; add whatever runtime files it lacks.
function ensureGitignore(root) {
  const file = path.join(forgeDir(root), '.gitignore');
  let have = '';
  try {
    have = fs.readFileSync(file, 'utf8');
  } catch {
    // No ignore file yet; write the full list below.
  }
  const lines = new Set(have.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE.split('\n').filter((l) => !lines.has(l));
  if (!missing.length) return;
  fs.writeFileSync(file, `${have}${have && !have.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
}

const files = (root) => ({
  state: path.join(forgeDir(root), 'state.json'),
  tasks: path.join(forgeDir(root), 'tasks.json'),
  lastCheck: path.join(forgeDir(root), 'last-check.json'),
  lastEdit: path.join(forgeDir(root), 'last-edit'),
});

function loadState(root) {
  return readJson(files(root).state) || fail('state.json is missing or unreadable.');
}

function saveState(root, state) {
  state.updatedAt = Date.now();
  writeJson(files(root).state, state);
}

function loadTasks(root) {
  return readJson(files(root).tasks, { tasks: [] });
}

function saveTasks(root, data) {
  writeJson(files(root).tasks, data);
}

function lastEditAt(root) {
  try {
    return fs.statSync(files(root).lastEdit).mtimeMs;
  } catch {
    return 0;
  }
}

function findTask(data, id) {
  const t = data.tasks.find((x) => x.id === id);
  if (!t) fail(`unknown task ${id}. Known: ${data.tasks.map((x) => x.id).join(', ') || 'none'}`);
  return t;
}

function readText(opts, key = 'summary') {
  if (opts.file) {
    const f = path.resolve(opts.file);
    if (!fs.existsSync(f)) fail(`--file ${opts.file} not found`);
    return { text: fs.readFileSync(f, 'utf8'), file: opts.file };
  }
  return { text: typeof opts[key] === 'string' ? opts[key] : '', file: null };
}

function reviewIsFresh(task, kind) {
  const r = task.reviews?.[kind];
  return r && r.verdict === 'pass' && r.at >= (task.lastFixAt || 0);
}

// ---------------------------------------------------------------- commands

function cmdInit(opts) {
  const root = path.resolve(opts.root || process.cwd());
  const dir = forgeDir(root);
  const stateFile = path.join(dir, 'state.json');
  const existing = readJson(stateFile);

  if (existing && !opts.fresh && opts.review && existing.mode !== 'review') {
    fail(`this folder already has a Forge run ("${existing.name}", ${existing.mode}, phase ${existing.phase}). Pass --fresh to start a review run; the old run's files move to .forge/history/.`);
  }
  if (existing && !opts.fresh) {
    existing.active = existing.phase !== 'done';
    existing.awaitingUser = null;
    saveState(root, existing);
    registerProject(root, existing.name);
    emit(root, 'run_resume', { name: existing.name, phase: existing.phase });
    console.log(`FORGE_ROOT=${root.replace(/\\/g, '/')}`);
    console.log(`Resumed Forge run "${existing.name}" in phase ${existing.phase}.`);
    cmdStatus(root);
    return;
  }
  let review = null;
  if (opts.review) {
    if (!isGitRepo(root)) fail('a review run compares a branch with its base, so the folder must be a git repository.');
    const baseRef = resolveBase(root, opts.base);
    if (!baseRef) fail(typeof opts.base === 'string' ? `can't find ${opts.base} in this repository.` : 'no main or master branch to compare with. Name one with --base <branch>.');
    review = inspectBranch(root, baseRef);
    if (!review) fail(`${baseRef} and the current branch share no history.`);
    if (!review.files.length) fail(`nothing to review: no changes since ${baseRef} (${review.mergeBase.slice(0, 10)}), committed or not. Name another base with --base <branch>.`);
  }

  if (existing && opts.fresh) {
    const hist = path.join(dir, 'history', String(Date.now()));
    fs.mkdirSync(hist, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      if (f === 'history' || f === 'bind.json') continue;
      fs.renameSync(path.join(dir, f), path.join(hist, f));
    }
  }

  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), `${GITIGNORE}\n`);
  const hasContent = walkFiles(root).some((f) => !/[\\/](\.forge|\.git|\.claude)[\\/]/.test(f));
  const mode = review ? 'review' : hasContent ? 'existing' : 'new';
  const name = opts.name || path.basename(root);
  const state = {
    version: 1,
    name,
    root: root.replace(/\\/g, '/'),
    request: typeof opts.request === 'string' ? opts.request : '',
    mode,
    phase: mode === 'new' ? 'interview' : 'discover',
    active: true,
    awaitingUser: null,
    maxRounds: Number(opts['max-rounds'] || 5),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    git: { commitPerTask: null, branch: review ? review.branch : null },
  };
  if (review) {
    const { files: changed, ...rest } = review;
    state.review = { ...rest, files: changed.map((f) => f.path), commits: review.commits.slice(0, 200) };
  }
  saveState(root, state);
  if (review) writeBaseline(root, olderTextFor(root, review));
  else if (mode === 'existing') writeBaseline(root);
  registerProject(root, name);
  emit(root, 'run_start', {
    name, mode, request: truncate(state.request, 2000), root: state.root,
    ...(review ? { review: { baseRef: review.baseRef, branch: review.branch, files: review.files.length, commits: review.commits.length } } : {}),
  });
  emit(root, 'phase', { phase: state.phase });
  console.log(`FORGE_ROOT=${root.replace(/\\/g, '/')}`);
  console.log(`Forge run "${name}" started. Mode: ${mode}. Phase: ${state.phase}.`);
  console.log(`State folder: ${dir}`);
  if (review) {
    console.log(describeBranch(review));
    console.log(`Reviewers see the changes with: git diff ${review.mergeBase.slice(0, 10)} (plus untracked files from git status).`);
    console.log(`Recorded a baseline from ${review.baseRef}: findings the branch added count, older ones don't.`);
  } else if (mode === 'existing') console.log('Recorded a baseline of pre-existing findings; only new ones will be blocked.');
  printStanding(root);
}

// What earlier retros asked for. The orchestrator reads init's output, so this is where it learns them.
function printStanding(root) {
  const proc = processNotes(root);
  const orch = guidanceFor(root, 'orchestrator');
  const specs = [...specialists(root).values()];
  if (!proc && !orch && !specs.length) return;
  console.log('\nStanding instructions from earlier retros. Follow them in this run:');
  if (proc) console.log(proc);
  if (orch) console.log(orch);
  for (const s of specs) {
    const when = s.when === 'every' ? 'every task' : s.when === 'sensitive' ? 'sensitive tasks and FINAL' : 'FINAL';
    console.log(`- Extra ${s.role} "${s.name}" gates ${when} (${s.id}, ${s.scope}): ${s.text || ''} Spawn ${SPECIALIST_AGENT[s.role]} with description "<TASK>: ${s.name} review" alongside the other reviewers, and pass it its brief ${s.brief.replace(/\\/g, '/')}.`);
  }
}

function cmdPhase(root, [phase]) {
  if (!PHASES.includes(phase)) fail(`phase must be one of ${PHASES.join(', ')}`);
  if (phase === 'done') fail('use `forge finish` to complete the run; it checks every gate first.');
  if (phase === 'retro') fail('use `forge retro start` to begin a retro.');
  const state = loadState(root);
  if (['plan', 'build', 'verify'].includes(phase) && !fs.existsSync(path.join(forgeDir(root), 'spec.md'))) {
    fail('write .forge/spec.md and get the user to approve it before leaving the spec phase.');
  }
  if (['plan', 'build', 'verify'].includes(phase) && !state.specApprovedAt) {
    fail('the spec has not been approved. After the user approves it, run `forge approve-spec`.');
  }
  if (['build', 'verify'].includes(phase) && !loadTasks(root).tasks.length) fail('no tasks yet. Write .forge/tasks.json and run `forge plan`.');
  state.phase = phase;
  state.awaitingUser = null;
  saveState(root, state);
  emit(root, 'phase', { phase });
  console.log(`Phase: ${phase}`);
}

function cmdApproveSpec(root) {
  const state = loadState(root);
  if (!fs.existsSync(path.join(forgeDir(root), 'spec.md'))) fail('.forge/spec.md does not exist.');
  state.specApprovedAt = Date.now();
  saveState(root, state);
  emit(root, 'spec_approved', {});
  console.log('Spec approved. Next: `forge phase plan`.');
}

function cmdNote(root, pos, opts) {
  const text = pos.join(' ') || opts.text;
  if (!text) fail('usage: forge note "<what you are doing and why>"');
  emit(root, 'note', { text: truncate(text, 1000) });
}

function cmdAsk(root, pos) {
  const question = pos.join(' ');
  if (!question) fail('usage: forge ask "<question for the user>"');
  const state = loadState(root);
  state.awaitingUser = { question, at: Date.now() };
  saveState(root, state);
  emit(root, 'question', { text: truncate(question, 1000), via: 'ask' });
  console.log('Marked as waiting for the user. Ask the question in your reply and end your turn.');
}

function detectCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set();
  const stack = new Set();
  const visit = (id) => {
    if (stack.has(id)) return id;
    if (seen.has(id)) return null;
    seen.add(id);
    stack.add(id);
    for (const d of byId.get(id)?.dependsOn || []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.delete(id);
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

function cmdPlan(root) {
  const data = readJson(files(root).tasks);
  if (!data || !Array.isArray(data.tasks) || !data.tasks.length) {
    fail('.forge/tasks.json must contain {"tasks": [...]} with at least one task.');
  }
  const errors = [];
  const ids = new Set();
  for (const t of data.tasks) {
    if (t.id === 'FINAL') continue;
    if (!/^T\d+$/.test(t.id || '')) errors.push(`task id "${t.id}" must look like T1, T2, ...`);
    if (ids.has(t.id)) errors.push(`duplicate id ${t.id}`);
    ids.add(t.id);
    if (!t.title) errors.push(`${t.id}: missing title`);
    if (!Array.isArray(t.acceptance) || !t.acceptance.length) errors.push(`${t.id}: needs at least one acceptance criterion`);
    for (const d of t.dependsOn || []) if (!data.tasks.some((x) => x.id === d)) errors.push(`${t.id}: depends on unknown ${d}`);
  }
  const cycle = detectCycle(data.tasks);
  if (cycle) errors.push(`dependency cycle through ${cycle}`);
  if (errors.length) fail(`plan is invalid:\n  ${errors.join('\n  ')}`);

  const old = loadTasks(root);
  data.tasks = data.tasks.filter((t) => t.id !== 'FINAL').map((t) => {
    const prev = old.tasks.find((x) => x.id === t.id) || {};
    return {
      dependsOn: [],
      files: [],
      sensitive: false,
      ...t,
      status: prev.status || t.status || 'pending',
      rounds: prev.rounds || 0,
      reviews: prev.reviews || {},
      lastFixAt: prev.lastFixAt || 0,
    };
  });
  const prevFinal = old.tasks.find((x) => x.id === 'FINAL') || {};
  const reviewRun = loadState(root).mode === 'review';
  data.tasks.push({
    id: 'FINAL',
    title: reviewRun ? 'Whole-branch review' : 'Whole-project review',
    description: reviewRun
      ? 'Every reviewer looks at everything the branch changed, including the fixes, against the intent in the spec.'
      : 'Every reviewer looks at the complete change set against the spec.',
    acceptance: ['All spec requirements are met', 'All gates pass on the full project'],
    dependsOn: data.tasks.map((t) => t.id),
    files: [],
    sensitive: true,
    // New work after a finished run (a retro's fix round) reopens the whole-project review.
    status: prevFinal.status === 'done' && data.tasks.some((t) => t.status !== 'done') ? 'pending' : prevFinal.status || 'pending',
    rounds: prevFinal.rounds || 0,
    reviews: prevFinal.reviews || {},
    lastFixAt: prevFinal.lastFixAt || 0,
  });
  saveTasks(root, data);
  emit(root, 'plan', {
    tasks: data.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, dependsOn: t.dependsOn, sensitive: t.sensitive })),
  });
  if (!fs.existsSync(path.join(forgeDir(root), 'checks.json'))) {
    const detected = detectChecks(root);
    console.log(`Note: .forge/checks.json is missing. Detected so far: ${detected.map((c) => c.name).join(', ') || 'nothing'}.`);
  }
  console.log(`Plan accepted: ${data.tasks.length - 1} tasks plus FINAL.`);
  printTasks(root, data);
}

function emitTask(root, t, extra = {}) {
  emit(root, 'task_update', { id: t.id, title: t.title, status: t.status, rounds: t.rounds, ...extra });
}

function cmdTask(root, [id, action], opts) {
  const state = loadState(root);
  const data = loadTasks(root);
  const t = findTask(data, id);
  const reason = typeof opts.reason === 'string' ? opts.reason : '';
  switch (action) {
    case 'start': {
      const unmet = (t.dependsOn || []).filter((d) => findTask(data, d).status !== 'done');
      if (unmet.length && id !== 'FINAL') fail(`${id} depends on unfinished ${unmet.join(', ')}`);
      t.status = 'in_progress';
      t.lastFixAt = Date.now();
      break;
    }
    case 'fix': {
      if (t.rounds >= state.maxRounds) {
        fail(`${id} has used all ${state.maxRounds} fix rounds. Run \`forge task ${id} blocked --reason "..."\` and ask the user how to proceed.`, 3);
      }
      t.rounds += 1;
      t.status = 'in_progress';
      t.lastFixAt = Date.now();
      break;
    }
    case 'blocked':
      if (!reason) fail('blocked needs --reason "<what is needed from the user>"');
      t.status = 'blocked';
      t.blockedReason = reason;
      break;
    case 'done': {
      if (id === 'FINAL') fail('FINAL is completed by `forge finish`.');
      const missing = reviewKindsFor(root, t).filter((k) => !reviewIsFresh(t, k));
      if (missing.length) {
        fail(`${id} cannot be done. Reviews missing, failed or older than the last fix: ${missing.join(', ')}.`, 2);
      }
      const check = ensureFreshCheck(root);
      if (!check.ok) fail(`${id} cannot be done: the full check is failing.\n${formatReport(check)}`, 2);
      t.status = 'done';
      t.doneAt = Date.now();
      break;
    }
    default:
      fail('usage: forge task <id> start|fix|blocked|done [--reason "..."]');
  }
  saveTasks(root, data);
  emitTask(root, t, reason ? { reason: truncate(reason, 500) } : {});
  console.log(`${id}: ${t.status}${action === 'fix' ? ` (round ${t.rounds}/${state.maxRounds})` : ''}`);
  if (action === 'start' || action === 'fix') console.log(reviewsNeeded(root, t));
}

function reviewsNeeded(root, t) {
  const specs = specialists(root);
  const lines = reviewKindsFor(root, t).map((k) => {
    const s = specs.get(k);
    return s
      ? `  ${k}: ${SPECIALIST_AGENT[s.role]}, description "${t.id}: ${k} review", brief ${s.brief.replace(/\\/g, '/')}`
      : `  ${k}: ${reviewerFor(root, k)}`;
  });
  return `Reviews ${t.id} needs before it can be done:\n${lines.join('\n')}`;
}

function cmdReview(root, [id, kind, verdict], opts) {
  if (!['pass', 'fail'].includes(verdict)) fail('verdict must be pass or fail');
  const data = loadTasks(root);
  const t = findTask(data, id);
  const kinds = reviewKindsFor(root, t);
  if (!kinds.includes(kind)) fail(`${id} takes these reviews: ${kinds.join(', ')}. "${kind}" is not one of them.`);
  const { text, file } = readText(opts);
  if (verdict === 'fail' && !text.trim()) fail('a failing review needs --file <findings.md> or --summary "..."');
  t.reviews = t.reviews || {};
  t.reviews[kind] = { verdict, at: Date.now(), summary: truncate(text, 4000), file };
  saveTasks(root, data);
  emit(root, 'review', { task: id, kind, verdict, summary: truncate(text.split(/\r?\n/).filter(Boolean).slice(0, 6).join(' · '), 600), file });
  console.log(`${id} ${kind} review: ${verdict}`);
}

function ensureFreshCheck(root) {
  const last = readJson(files(root).lastCheck);
  if (last && last.ok && last.at > lastEditAt(root)) return last;
  const summary = runChecks(root);
  return summary;
}

function cmdCheck(root, opts) {
  const summary = runChecks(root, { quick: !!opts.quick });
  console.log(formatReport(summary));
  process.exit(summary.ok ? 0 : 1);
}

function cmdScan(root, [file]) {
  const r = scanFile(path.resolve(file), root);
  if (!r) return console.log('Not a scanned file type.');
  console.log(JSON.stringify(newFindings(root, r), null, 2));
}

function cmdFinish(root, opts) {
  const state = loadState(root);
  const data = loadTasks(root);
  const problems = [];
  const work = data.tasks.filter((t) => t.id !== 'FINAL');
  if (!work.length) problems.push('there are no tasks.');
  const blocked = work.filter((t) => t.status === 'blocked');
  const open = work.filter((t) => !['done', 'blocked'].includes(t.status));
  if (open.length) problems.push(`unfinished tasks: ${open.map((t) => `${t.id} (${t.status})`).join(', ')}`);
  if (blocked.length && !opts['accept-blocked']) {
    problems.push(`blocked tasks: ${blocked.map((t) => t.id).join(', ')}. Only pass --accept-blocked if the user agreed to ship without them.`);
  }
  const final = findTask(data, 'FINAL');
  const editAt = lastEditAt(root);
  const staleFinal = reviewKindsFor(root, final).filter((k) => {
    const r = final.reviews?.[k];
    return !r || r.verdict !== 'pass' || r.at < Math.max(editAt, final.lastFixAt || 0);
  });
  if (staleFinal.length) problems.push(`FINAL reviews missing, failed or older than the latest edit: ${staleFinal.join(', ')}`);
  const check = ensureFreshCheck(root);
  if (!check.ok) problems.push(`the full check is failing:\n${formatReport(check)}`);
  if (problems.length) fail(`cannot finish yet:\n- ${problems.join('\n- ')}`, 2);

  final.status = 'done';
  final.doneAt = Date.now();
  saveTasks(root, data);
  emitTask(root, final);
  state.phase = 'done';
  state.active = false;
  state.finishedAt = Date.now();
  saveState(root, state);
  emit(root, 'phase', { phase: 'done' });
  emit(root, 'run_end', {
    ok: true,
    durationMs: state.finishedAt - state.startedAt,
    tasks: work.length,
    blocked: blocked.map((t) => t.id),
  });
  console.log('Forge run complete. All gates passed.');
}

function printTasks(root, data) {
  for (const t of data.tasks) {
    const revs = reviewKindsFor(root, t).map((k) => {
      const r = t.reviews?.[k];
      if (!r) return `${k}:-`;
      return `${k}:${r.verdict}${r.at < (t.lastFixAt || 0) ? '(stale)' : ''}`;
    }).join(' ');
    const deps = t.dependsOn?.length && t.id !== 'FINAL' ? ` deps:${t.dependsOn.join(',')}` : '';
    console.log(`  ${t.id.padEnd(5)} ${t.status.padEnd(11)} r${t.rounds} ${revs}${deps}  ${t.title}`);
  }
}

function cmdStatus(root) {
  const state = loadState(root);
  const data = loadTasks(root);
  const last = readJson(files(root).lastCheck);
  console.log(`Run: ${state.name}  Mode: ${state.mode}  Phase: ${state.phase}  Active: ${state.active}`);
  console.log(`Spec approved: ${state.specApprovedAt ? 'yes' : 'no'}  Max fix rounds: ${state.maxRounds}`);
  if (state.review) {
    const r = state.review;
    console.log(`Reviewing branch ${r.branch} against ${r.baseRef}: ${r.files.length} files, ${r.commits.length} commits. Diff base: ${r.mergeBase.slice(0, 10)} (git diff ${r.mergeBase.slice(0, 10)}).`);
    console.log(`Branch head when the review started: ${r.head.slice(0, 10)}. Forge's fixes: git diff ${r.head.slice(0, 10)}`);
  }
  if (state.git?.commitPerTask != null) console.log(`Git: commit per task = ${state.git.commitPerTask}${state.git.branch ? `, branch ${state.git.branch}` : ''}`);
  if (state.awaitingUser) console.log(`Waiting for user: ${state.awaitingUser.question}`);
  const docs = ['context.md', 'spec.md', 'design.md', 'conventions.md', 'checks.json', 'tasks.json']
    .map((f) => `${f}:${fs.existsSync(path.join(forgeDir(root), f)) ? 'yes' : 'no'}`).join('  ');
  console.log(`Files: ${docs}`);
  if (last) {
    const stale = last.at < lastEditAt(root) ? ' (stale: files changed since)' : '';
    console.log(`Last full check: ${last.ok ? 'PASS' : 'FAIL'} at ${new Date(last.at).toLocaleTimeString()}${stale}`);
  }
  if (data.tasks.length) {
    console.log('Tasks:');
    printTasks(root, data);
  }
  printStanding(root);
}

function cmdGit(root, opts) {
  const state = loadState(root);
  if (opts['commit-per-task'] !== undefined) state.git.commitPerTask = opts['commit-per-task'] !== 'false';
  if (typeof opts.branch === 'string') state.git.branch = opts.branch;
  saveState(root, state);
  console.log(`Git settings: ${JSON.stringify(state.git)}`);
}

const LEARN_USAGE = `usage:
  forge learn list
  forge learn add --kind guidance --scope global|project [--for ${AUDIENCES.join(',')}] --text "..." | --file f
  forge learn add --kind process --scope global|project --text "..."
  forge learn add --kind specialist --scope global|project --name <kebab-name> --role reviewer|tester --when ${WHEN.join('|')} --summary "..." --file <brief.md>
  forge learn add --kind check --name "..." --command "..." [--check-kind test|lint|build|security] [--timeout seconds]
  forge learn remove <id>`;

function cmdLearn(root, [action, id], opts) {
  if (!action || action === 'list') {
    const items = loadLearnings(root);
    console.log(items.length ? items.map(describeLearning).join('\n') : 'No learnings yet.');
    console.log(`\nEvery project: ${path.join(LEARN_HOME, 'learnings.json')}\nThis project: ${path.join(forgeDir(root), 'learnings.json')}`);
    return;
  }
  if (action === 'remove') {
    if (!id) fail(LEARN_USAGE);
    const removed = removeLearning(root, id);
    if (!removed) fail(`no learning ${id}. See \`forge learn list\`.`);
    emit(root, 'learning_removed', { id, text: describeLearning(removed) });
    console.log(`Removed ${describeLearning(removed)}`);
    return;
  }
  if (action !== 'add') fail(LEARN_USAGE);

  const kind = opts.kind;
  if (!LEARN_KINDS.includes(kind)) fail(`--kind must be one of ${LEARN_KINDS.join(', ')}.\n${LEARN_USAGE}`);
  const scope = kind === 'check' ? opts.scope || 'project' : opts.scope;
  if (!['global', 'project'].includes(scope)) fail('--scope is required: global applies to every future Forge run, project only to this one.');
  const { text } = readText(opts, kind === 'specialist' ? 'summary' : 'text');
  let item;
  switch (kind) {
    case 'guidance': {
      const audience = String(opts.for || 'all').split(',').map((f) => f.trim()).filter(Boolean);
      const unknown = audience.filter((f) => !AUDIENCES.includes(f));
      if (unknown.length) fail(`--for takes ${AUDIENCES.join(', ')}; not ${unknown.join(', ')}.`);
      if (!text.trim()) fail('guidance needs --text "..." or --file <file>.');
      item = { kind, for: audience, text: text.trim() };
      break;
    }
    case 'process':
      if (!text.trim()) fail('process changes need --text "...".');
      item = { kind, text: text.trim() };
      break;
    case 'specialist': {
      const name = String(opts.name || '');
      if (!SPECIALIST_NAME.test(name)) fail('--name must be 2-24 lowercase letters, digits or dashes, like perf or api-contract.');
      if (BASE_REVIEWS.includes(name)) fail(`"${name}" is a built-in review.`);
      const role = opts.role || 'reviewer';
      if (!SPECIALIST_AGENT[role]) fail('--role must be reviewer (read-only, judges the work) or tester (may add tests).');
      const when = opts.when || 'every';
      if (!WHEN.includes(when)) fail(`--when must be one of ${WHEN.join(', ')}.`);
      if (typeof opts.file !== 'string' || !fs.existsSync(opts.file)) fail('--file <brief.md> is required: the specialist\'s full instructions.');
      const brief = fs.readFileSync(opts.file, 'utf8').trim();
      if (brief.length < 200) fail('the brief is too thin to act on. Say what to look for, how to check it, and what counts as a failure.');
      const summary = typeof opts.summary === 'string' ? opts.summary.trim() : brief.split(/\r?\n/).find((l) => l.trim())?.replace(/^#+\s*/, '') || '';
      const dir = briefDir(scope, root);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.md`), `${brief}\n`);
      item = { kind, name, role, when, text: summary };
      break;
    }
    case 'check': {
      if (scope !== 'project') fail('checks are commands for this project. For every project, record guidance for the architect instead: --kind guidance --for architect.');
      const name = typeof opts.name === 'string' ? opts.name.trim() : '';
      const command = typeof opts.command === 'string' ? opts.command.trim() : '';
      if (!name || !command) fail('a check needs --name "..." and --command "...".');
      const file = path.join(forgeDir(root), 'checks.json');
      const checks = readJson(file, { checks: [] });
      if (checks.checks.some((c) => c.name === name)) fail(`checks.json already has a check called "${name}".`);
      checks.checks.push({ name, kind: opts['check-kind'] || 'test', cmd: command, timeoutSec: Number(opts.timeout) || 600 });
      writeJson(file, checks);
      emit(root, 'config_change', { file: 'checks.json' });
      item = { kind, name, command };
      break;
    }
    default:
      fail(LEARN_USAGE);
  }
  const entry = addLearning(root, scope, item);
  emit(root, 'learning', { id: entry.id, kind, scope, text: describeLearning(entry) });
  console.log(`Recorded ${describeLearning(entry)}`);
}

function cmdRetro(root, [action], opts) {
  const state = loadState(root);
  if (action === 'start') {
    if (state.phase !== 'done' && !opts.force) fail('a retro looks back at a finished run. Finish it first with `forge finish`.');
    state.phase = 'retro';
    state.active = true;
    state.awaitingUser = null;
    state.retroStartedAt = Date.now();
    saveState(root, state);
    emit(root, 'phase', { phase: 'retro' });
    const items = loadLearnings(root);
    console.log('Retro started. Ending your turn is fine while you talk it through with the user.');
    console.log(items.length ? `Learnings already in force:\n${items.map((i) => `  ${describeLearning(i)}`).join('\n')}` : 'No learnings recorded yet.');
    return;
  }
  if (action === 'end') {
    if (!['retro', 'done'].includes(state.phase)) fail(`the run is in ${state.phase}. Finish the fix round (\`forge finish\`) before ending the retro.`);
    const learned = loadLearnings(root).filter((i) => i.createdAt >= (state.retroStartedAt || 0));
    if (state.phase === 'retro') {
      const open = loadTasks(root).tasks.filter((t) => !['done', 'blocked'].includes(t.status));
      if (open.length) fail(`tasks are still open: ${open.map((t) => t.id).join(', ')}. Build them and run \`forge finish\` first.`);
      state.phase = 'done';
      state.active = false;
      emit(root, 'phase', { phase: 'done' });
    }
    state.retroEndedAt = Date.now();
    saveState(root, state);
    emit(root, 'retro_end', { learned: learned.length, items: learned.map(describeLearning) });
    console.log(`Retro closed. ${learned.length} learning${learned.length === 1 ? '' : 's'} recorded:`);
    for (const i of learned) console.log(`  ${describeLearning(i)}`);
    return;
  }
  fail('usage: forge retro start|end');
}

function ping() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: DASHBOARD_PORT, path: '/api/ping', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function openBrowser(url) {
  const opts = { detached: true, stdio: 'ignore' };
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { ...opts, windowsHide: true }).unref();
  else if (process.platform === 'darwin') spawn('open', [url], opts).unref();
  else spawn('xdg-open', [url], opts).unref();
}

async function cmdDashboard(opts) {
  const root = findProjectRoot(process.cwd());
  const url = `http://127.0.0.1:${DASHBOARD_PORT}/${root ? `?project=${encodeURIComponent(root.replace(/\\/g, '/'))}` : ''}`;
  if (!(await ping())) {
    const logFile = path.join(FORGE_HOME, 'dashboard.log');
    const out = fs.openSync(logFile, 'a');
    spawn(process.execPath, [path.join(FORGE_HOME, 'dashboard', 'server.mjs')], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    }).unref();
    for (let i = 0; i < 25 && !(await ping()); i++) await new Promise((r) => setTimeout(r, 200));
    if (!(await ping())) fail(`dashboard did not start; see ${logFile}`);
  }
  if (!opts['no-open']) openBrowser(url);
  console.log(`Dashboard: ${url}`);
}

// The orchestrator runs every forge command through its Bash tool, so the PreToolUse hook
// should have touched hooks-alive moments ago. If not, the session isn't linked to the run
// and the edit scanner, guards and Stop hook are all off.
function warnIfHooksDetached(root) {
  const state = readJson(files(root).state);
  if (!state?.active) return;
  let age = Infinity;
  try {
    age = Date.now() - fs.statSync(path.join(forgeDir(root), 'hooks-alive')).mtimeMs;
  } catch {
    // Never touched: the hooks have not run for this run at all.
  }
  if (age < 120000) return;
  process.stderr.write([
    'WARNING: Forge hooks are not active for this session. Edit scanning, guards, the Stop hook and dashboard tracking are OFF.',
    `Fix: run  node "${path.join(FORGE_HOME, 'bin', 'forge.mjs').replace(/\\/g, '/')}" init --root "${root.replace(/\\/g, '/')}"  (it resumes the run and relinks the session).`,
    'If it persists, check that ~/.claude/settings.json still contains the Forge hooks (re-run install.mjs).',
    '(If you are running this command by hand outside Claude, ignore this.)',
    '',
  ].join('\n'));
}

// ---------------------------------------------------------------- main

const [cmd, ...rest] = process.argv.slice(2);
const { pos, opts } = parseArgs(rest);
if (['status', 'phase', 'approve-spec', 'note', 'plan', 'task', 'review', 'finish', 'learn', 'retro'].includes(cmd)) {
  const r = findProjectRoot(process.cwd());
  if (r) warnIfHooksDetached(r);
}

const HELP = `forge <command>
  init [--request "..."] [--name n] [--fresh]   start or resume a run in the current folder
       [--review [--base <branch>]]             review and fix the current branch's changes instead of building
  status                                        print phase, tasks, reviews and last check
  phase <discover|interview|spec|plan|build|verify>
  approve-spec                                  record that the user approved .forge/spec.md
  note "<text>"                                 show what the orchestrator is doing on the dashboard
  ask "<question>"                              mark the run as waiting for the user
  plan                                          validate .forge/tasks.json and add the FINAL task
  task <id> start|fix|blocked|done [--reason]   move a task through its lifecycle
  review <id> <kind> <pass|fail> [--file f | --summary s]   kind: tests, code, security, prose or a specialist
  check [--quick]                               run every gate; exits 1 on failure
  git [--commit-per-task true|false] [--branch name]
  finish [--accept-blocked]                     complete the run once every gate passes
  retro start|end                               look back at a finished run and record what to improve
  learn list|add|remove                         standing guidance, process changes, specialists and checks
  dashboard [--no-open]                         start the live dashboard and open it
  scan <file>                                   debug: show scanner findings for one file`;

switch (cmd) {
  case 'init': cmdInit(opts); break;
  case 'status': cmdStatus(requireRoot()); break;
  case 'phase': cmdPhase(requireRoot(), pos); break;
  case 'approve-spec': cmdApproveSpec(requireRoot()); break;
  case 'note': cmdNote(requireRoot(), pos, opts); break;
  case 'ask': cmdAsk(requireRoot(), pos); break;
  case 'plan': cmdPlan(requireRoot()); break;
  case 'task': cmdTask(requireRoot(), pos, opts); break;
  case 'review': cmdReview(requireRoot(), pos, opts); break;
  case 'check': cmdCheck(requireRoot(), opts); break;
  case 'scan': cmdScan(requireRoot(), pos); break;
  case 'git': cmdGit(requireRoot(), opts); break;
  case 'finish': cmdFinish(requireRoot(), opts); break;
  case 'retro': cmdRetro(requireRoot(), pos, opts); break;
  case 'learn': cmdLearn(requireRoot(), pos, opts); break;
  case 'dashboard': await cmdDashboard(opts); break;
  default: console.log(HELP); if (cmd && cmd !== 'help') process.exit(1);
}
