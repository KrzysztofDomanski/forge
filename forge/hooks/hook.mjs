#!/usr/bin/env node
// Single entry point for every Forge hook. Usage: node hook.mjs <EventName>
// It records dashboard events, enforces guards, rejects edits that add placeholders,
// AI-sounding prose or secrets, and keeps the orchestrator working until the run is finished.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FORGE_HOME, forgeDir, readJson, writeJson, withLock, emit, truncate, normalizePath } from '../lib/util.mjs';
import { scanFile, newFindings, relKey } from '../lib/scan.mjs';
import { checkInFlight } from '../lib/checks.mjs';
import { BASE_REVIEWER, reviewerFor, reviewKindsFor, roleOf, guidanceFor, specialists } from '../lib/learn.mjs';

const EVENT = process.argv[2];
const SESSIONS = path.join(FORGE_HOME, 'sessions');
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const QUIET_TOOLS = new Set(['SubagentHandback', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
const KIND_FOR = Object.fromEntries(Object.entries(BASE_REVIEWER).map(([k, v]) => [v, k]));
const SPECIALIST_TYPES = new Set(['forge-specialist-reviewer', 'forge-specialist-tester']);
// These agents may only write inside .forge/ (their notes and findings).
const READ_ONLY_AGENTS = new Set(['forge-explorer', 'forge-code-reviewer', 'forge-security-reviewer', 'forge-prose-reviewer', 'forge-specialist-reviewer', 'forge-retro-analyst']);
const PROTECTED_STATE = new Set(['learnings.json', 'state.json','baseline.json', 'last-check.json', 'events.jsonl', 'agents.json', 'stop.json', 'last-edit', 'last-user-input', 'hooks-alive', 'report-captured', 'transcripts.json', 'owner.json']);
const WATCHED_CONFIG = new Set(['checks.json', 'prose-allow.txt']);
const MAIN_ONLY_COMMANDS = /forge\.mjs["']?\s+(init|phase|approve-spec|plan|task|finish|git|ask|retro|learn)\b/;
const FORGE_CHECK = /forge\.mjs["']?\s+check\b/;
// Claude Code moves a shell command to the background after about three minutes, whatever its timeout.
const MOVED_TO_BACKGROUND = /moved to the background[\s\S]*?written to:\s*(\S+\.output)/i;
const SECRET_PATH = /(^|[\\/])(\.env(\.(?!example\b|sample\b|template\b|defaults?\b)[\w.-]+)?|id_rsa|id_ed25519|id_ecdsa|[^\\/]+\.pem|[^\\/]+\.key|[^\\/]+\.pfx|[^\\/]+\.p12|credentials\.json|\.npmrc|\.pypirc|\.netrc|secrets?\.(json|ya?ml|toml))$/i;
const ENV_FILE = String.raw`(^|[\s/\\"'=<])\.env(\.(?!example|sample|template|defaults?)[\w-]+)?(?=$|[\s"';|&)])`;
const SECRET_BASH = new RegExp(String.raw`\b(cat|type|more|less|head|tail|gc|get-content|grep|rg|findstr|source|sed|awk|bat|code|notepad|cp|copy|xxd|od|strings)\b[^|;&]*${ENV_FILE}|(^|[;&|]\s*)\.\s+[^|;&]*${ENV_FILE}|\bprintenv\b|\bGet-ChildItem\s+env:|\b(dir|ls|gci)\s+env:`, 'i');
const DANGEROUS_BASH = [
  { re: /\bgit\s+push\b/, why: 'Forge never pushes. The user pushes when they are ready.' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s+\.|restore\s+\.)/, why: 'This discards work. Fix forward instead.' },
  { re: /\bgit\s+.*--force\b|\bgit\s+.*\s-f\b.*\b(push|branch)\b/, why: 'Force operations are not allowed in a Forge run.' },
  { re: /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|[A-Za-z]:\\?)(\s|$)/i, why: 'Refusing to delete a root or home directory.' },
  { re: /\bRemove-Item\b.*-Recurse.*\s(C:\\|~|\$HOME|\$env:USERPROFILE)(\s|$)/i, why: 'Refusing to delete a root or home directory.' },
  { re: /--no-verify\b/, why: 'Skipping git hooks is not allowed.' },
];

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

function deny(input, reason, root) {
  if (root) {
    emit(root, 'guard', {
      tool: input.tool_name,
      agentId: input.agent_id || 'main',
      reason: truncate(reason, 400),
      target: truncate(String(targetOf(input)).replace(/\s+/g, ' '), 300),
    });
  }
  out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Forge guard: ${reason}` } });
}

function sessionFile(id) {
  return path.join(SESSIONS, `${String(id).replace(/[^\w-]/g, '_')}.json`);
}

// Links this session to a run after `forge init` has executed. The root comes from the
// FORGE_ROOT line init prints, not from the command text, because the command may use
// shell variables ($PWD, $(pwd)) or relative paths that only the shell can resolve.
function bindSession(input) {
  if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return;
  if (input.agent_id || !/forge\.mjs["']?\s+init\b/.test(input.tool_input?.command || '')) return;
  const resp = input.tool_response || {};
  const text = typeof resp === 'string' ? resp : `${resp.stdout || ''}\n${responseText(resp)}`;
  const m = text.match(/^FORGE_ROOT=(.+?)\s*$/m);
  if (!m) return;
  const root = path.resolve(m[1]);
  if (!fs.existsSync(path.join(forgeDir(root), 'state.json'))) return;
  writeJson(sessionFile(input.session_id), { root: normalizePath(root), boundAt: Date.now() });
  recordTranscriptDir(root, input.transcript_path, true);
  emit(root, 'session_bound', { session: String(input.session_id).slice(0, 8) });
}

function resolveRun(input) {
  const s = readJson(sessionFile(input.session_id));
  if (!s) return null;
  const root = path.resolve(s.root);
  const state = readJson(path.join(forgeDir(root), 'state.json'));
  if (!state) return null;
  return { root, state };
}

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(Date.now()));
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function insideDir(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function targetOf(input) {
  const ti = input.tool_input || {};
  // Bash and PowerShell calls carry a plain-language description; it reads better than the command.
  if ((input.tool_name === 'Bash' || input.tool_name === 'PowerShell') && ti.description) return ti.description;
  return ti.file_path || ti.notebook_path || ti.path || ti.pattern || ti.command || ti.url || ti.query || ti.description || '';
}

function shortTarget(root, input) {
  const t = String(targetOf(input));
  if (/[\\/]/.test(t) && t.length < 400 && !/\s/.test(t.trim())) {
    try {
      return normalizePath(path.relative(root, path.resolve(root, t))) || t;
    } catch {
      return t;
    }
  }
  return truncate(t.replace(/\s+/g, ' '), 140);
}

function taskFromText(text) {
  const m = String(text || '').match(/\b(T\d+|FINAL|RETRO)\b/);
  return m ? m[1] : null;
}

// ------------------------------------------------------------ agent bookkeeping

function agentsFile(root) {
  return path.join(forgeDir(root), 'agents.json');
}

function withAgents(root, fn) {
  return withLock(agentsFile(root), () => {
    const data = readJson(agentsFile(root), { calls: {}, links: {} });
    const result = fn(data);
    writeJson(agentsFile(root), data);
    return result;
  });
}

function responseText(resp) {
  if (resp == null) return '';
  if (typeof resp === 'string') return resp;
  if (typeof resp.handbackReport?.text === 'string') return resp.handbackReport.text;
  if (Array.isArray(resp)) return resp.map(responseText).join('\n');
  if (Array.isArray(resp.content)) return resp.content.map((c) => (typeof c === 'string' ? c : c.text || '')).join('\n');
  for (const k of ['result', 'text', 'output', 'stdout', 'message', 'content']) {
    if (typeof resp[k] === 'string') return resp[k];
  }
  return JSON.stringify(resp);
}

// ------------------------------------------------------------ handlers

function onPreToolUse(input) {
  const run = resolveRun(input);
  if (!run || !run.state.active) return;
  const { root } = run;
  touch(path.join(forgeDir(root), 'hooks-alive'));
  if (!input.agent_id && input.transcript_path) recordTranscriptDir(root, input.transcript_path, true);
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const agentType = input.agent_type || null;
  const isSub = !!input.agent_id;

  // Secret files stay out of the model's context entirely.
  const p = ti.file_path || ti.notebook_path || ti.path;
  if (p && SECRET_PATH.test(String(p))) deny(input, `${p} looks like a secrets file. Read config through .env.example and environment variables instead.`, root);

  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(ti.command || '');
    if (SECRET_BASH.test(cmd)) deny(input, 'that command would print secrets (.env or environment). Use .env.example to learn variable names.', root);
    for (const d of DANGEROUS_BASH) if (d.re.test(cmd)) deny(input, d.why, root);
    if (isSub && MAIN_ONLY_COMMANDS.test(cmd)) deny(input, 'only the orchestrator moves tasks and phases. Report back instead.', root);
    if (FORGE_CHECK.test(cmd)) {
      withAgents(root, (d) => {
        d.checkStarts = d.checkStarts || {};
        d.checkStarts[input.agent_id || 'main'] = Date.now();
      });
    }
    if (!isSub && SLEEP_POLL.test(cmd)) {
      const live = liveAgents(root);
      if (live.length) {
        deny(input, `${live.length} Forge agent${live.length > 1 ? 's are' : ' is'} still working in the background. Don't wait in a shell loop: `
          + 'you get a message as each agent finishes. End your turn now (the Forge Stop hook allows it while agents are running) and continue when the next report arrives.', root);
      }
    }
    const rev = cmd.match(/forge\.mjs["']?\s+review\s+(\S+)\s+(\S+)/);
    if (rev) {
      const expected = reviewerFor(root, rev[2]);
      if (!expected) deny(input, `unknown review kind ${rev[2]}.`, root);
      if (agentType !== expected) deny(input, `${rev[2]} verdicts can only be recorded by ${expected}.`, root);
    }
    if (/forge\.mjs["']?\s+approve-spec\b/.test(cmd)) {
      const lastUser = mtime(path.join(forgeDir(root), 'last-user-input'));
      const specAt = mtime(path.join(forgeDir(root), 'spec.md'));
      if (!specAt) deny(input, 'write .forge/spec.md first.', root);
      if (lastUser <= specAt) deny(input, 'the user has not responded since spec.md last changed. Show them the spec and ask for approval first.', root);
    }
  }

  if (EDIT_TOOLS.has(tool) && p) {
    const abs = path.resolve(root, String(p));
    if (!insideDir(abs, root) && !insideDir(abs, os.tmpdir()) && !insideDir(abs, path.join(os.homedir(), '.claude'))) {
      deny(input, `${p} is outside the project folder ${root}.`, root);
    }
    if (insideDir(abs, forgeDir(root)) && PROTECTED_STATE.has(path.basename(abs))) {
      deny(input, `${path.basename(abs)} is managed by the forge CLI. Use forge commands instead of editing it.`, root);
    }
    if (agentType && READ_ONLY_AGENTS.has(agentType) && !insideDir(abs, forgeDir(root))) {
      deny(input, `${agentType} is read-only for project files. Write findings to .forge/ and let the implementer change code.`, root);
    }
  }

  if (AGENT_TOOLS.has(tool)) {
    const id = input.tool_use_id || `call-${Date.now()}`;
    const agentType2 = ti.subagent_type || 'general-purpose';
    const task = taskFromText(ti.description) || taskFromText(ti.prompt);
    withAgents(root, (d) => {
      d.calls[id] = {
        agentType: agentType2, task, description: truncate(String(ti.description || ''), 200), startedAt: Date.now(),
        parent: input.agent_id || 'main', background: !!ti.run_in_background,
      };
    });
    emit(root, 'agent_start', {
      id,
      agentType: agentType2,
      description: truncate(ti.description || '', 200),
      prompt: truncate(ti.prompt || '', 2500),
      task,
      parent: input.agent_id || 'main',
      background: !!ti.run_in_background,
    });
    return;
  }

  if (tool === 'AskUserQuestion') {
    const qs = (ti.questions || []).map((q) => q.question).filter(Boolean);
    emit(root, 'question', { text: truncate(qs.join(' | ') || 'Question for you', 1000), via: 'AskUserQuestion' });
    return;
  }

  if (QUIET_TOOLS.has(tool)) return;
  emit(root, 'activity', { agentId: input.agent_id || 'main', agentType, tool, target: shortTarget(root, input), phase: 'start', toolUseId: input.tool_use_id });
}

function onPostToolUse(input) {
  bindSession(input);
  const run = resolveRun(input);
  if (!run || !run.state.active) return;
  const { root } = run;
  const tool = input.tool_name;
  const ti = input.tool_input || {};

  // A `forge check` that outlived the shell's patience keeps running in the background. Remember
  // whose it is so neither that agent nor the orchestrator walks away before the result arrives.
  if ((tool === 'Bash' || tool === 'PowerShell') && FORGE_CHECK.test(String(ti.command || ''))) {
    const moved = responseText(input.tool_response).match(MOVED_TO_BACKGROUND);
    if (moved) {
      const key = input.agent_id || 'main';
      withAgents(root, (d) => {
        d.bgChecks = d.bgChecks || {};
        d.bgChecks[key] = { since: d.checkStarts?.[key] || Date.now() - 5 * 60 * 1000, output: moved[1], at: Date.now() };
      });
      emit(root, 'check_backgrounded', { agentId: key, output: moved[1] });
    }
  }

  if (AGENT_TOOLS.has(tool)) {
    const id = input.tool_use_id;
    const resp = input.tool_response && typeof input.tool_response === 'object' ? input.tool_response : {};
    const text = responseText(input.tool_response);
    // The Agent result names the agent it started. That is the authoritative link; the
    // SubagentStart guess is corrected here if it picked the wrong call.
    if (resp.agentId) {
      withAgents(root, (d) => {
        for (const [cid, c] of Object.entries(d.calls)) {
          if (cid !== id && c.agentId === resp.agentId) delete c.agentId;
        }
        if (d.calls[id]) {
          d.calls[id].agentId = resp.agentId;
          d.calls[id].linked = 'result';
        }
        d.links[resp.agentId] = id;
      });
      emit(root, 'agent_link', { id, agentId: resp.agentId, agentType: resp.agentType, authoritative: true });
    }
    // In the desktop app agents run in the background by default: the tool returns at once with
    // status "async_launched" while the agent keeps working. SubagentStop marks the real end.
    const call = readJson(agentsFile(root), { calls: {} }).calls[id] || {};
    const launchedOnly = resp.isAsync === true || resp.status === 'async_launched' || call.background
      || /launched successfully|working in the background/i.test(text.slice(0, 400));
    if (launchedOnly) {
      emit(root, 'agent_background', { id, agentId: resp.agentId });
      return;
    }
    withAgents(root, (d) => {
      if (d.calls[id]) d.calls[id].endedAt = Date.now();
    });
    const ok = resp.status ? resp.status === 'completed' : !/^\s*(error|failed)/i.test(text);
    emit(root, 'agent_end', { id, ok, summary: truncate(text, 3000), durationMs: input.duration_ms, final: true });
    return;
  }

  if (tool === 'AskUserQuestion') {
    touch(path.join(forgeDir(root), 'last-user-input'));
    clearAwaiting(root);
    emit(root, 'answer', { text: truncate(responseText(input.tool_response), 1000) });
    return;
  }

  // Lets the dashboard tell "running a long command" apart from "thinking about the next step".
  if (!QUIET_TOOLS.has(tool)) emit(root, 'activity_end', { agentId: input.agent_id || 'main', toolUseId: input.tool_use_id, ok: !isErrorResponse(input.tool_response) });

  if (!EDIT_TOOLS.has(tool)) return;
  const p = ti.file_path || ti.notebook_path;
  if (!p) return;
  const abs = path.resolve(root, String(p));
  if (insideDir(abs, forgeDir(root)) && WATCHED_CONFIG.has(path.basename(abs))) {
    // Gate configuration changes are allowed but always visible to the user.
    emit(root, 'config_change', { file: path.basename(abs), agentId: input.agent_id || 'main', agentType: input.agent_type || null });
  }
  if (insideDir(abs, forgeDir(root)) || !insideDir(abs, root)) return;
  touch(path.join(forgeDir(root), 'last-edit'));

  const result = scanFile(abs, root);
  if (!result) return;
  const found = newFindings(root, result);
  const problems = [];
  const fmt = (h) => `  line ${h.n} [${h.rule}] ${h.text.trim().slice(0, 160)}${h.hint ? `  → ${h.hint}` : ''}`;
  if (found.secrets.length) problems.push(`Possible secrets (move them to environment variables):\n${found.secrets.map(fmt).join('\n')}`);
  if (found.placeholders.length) problems.push(`Placeholder or unfinished code (write the real implementation, or report what you need):\n${found.placeholders.map(fmt).join('\n')}`);
  if (found.prose.length) problems.push(`AI-sounding wording in comments/docs (rewrite plainly, see ${normalizePath(path.join(FORGE_HOME, 'style', 'STYLE.md'))}):\n${found.prose.map(fmt).join('\n')}`);
  if (!problems.length) return;
  const rel = relKey(root, abs);
  emit(root, 'hook_block', {
    agentId: input.agent_id || 'main',
    file: rel,
    kinds: [found.secrets.length && 'secrets', found.placeholders.length && 'placeholders', found.prose.length && 'prose'].filter(Boolean),
    detail: truncate(problems.join('\n'), 1500),
  });
  const note = found.baselined ? '\n(This file had pre-existing findings; the list includes them because the count went up.)' : '';
  process.stderr.write(`Forge rejected this edit to ${rel}. Fix these before continuing:\n${problems.join('\n')}${note}\n`);
  process.exit(2);
}

function clearAwaiting(root) {
  const f = path.join(forgeDir(root), 'state.json');
  const state = readJson(f);
  if (state?.awaitingUser) {
    state.awaitingUser = null;
    writeJson(f, state);
  }
}

// Subagent hand-backs and background notifications arrive through UserPromptSubmit too.
// They must never count as the user replying (that would unlock spec approval).
const MACHINE_PROMPT = /^\s*<(agent-message|task-notification|side-sessions-event|ci-monitor-event|system-reminder)\b|\[SYSTEM NOTIFICATION|\[Subagent hand-back\]/;

function isErrorResponse(resp) {
  if (!resp) return false;
  if (typeof resp === 'string') return /^\s*(error|<tool_use_error>)/i.test(resp);
  return resp.is_error === true || resp.success === false || (typeof resp.exitCode === 'number' && resp.exitCode !== 0) || resp.interrupted === true;
}

function onUserPromptSubmit(input) {
  const run = resolveRun(input);
  if (!run) return;
  const prompt = input.prompt || '';
  if (MACHINE_PROMPT.test(prompt)) {
    // A background agent's final report arrives as a hand-back message to the orchestrator.
    const m = prompt.match(/<agent-message from="([\w-]+)">([\s\S]*?)(<\/agent-message>|$)/);
    if (m && run.state.active) {
      const body = m[2].replace(/^\s*\[Subagent hand-back\][^\n]*\n?/, '').replace(/^\s*\[harness:[^\]]*\]\s*/gm, '').replace(/^ {2}/gm, '').trim();
      emit(run.root, 'agent_report', { agentId: m[1], text: truncate(body, 20000) });
    }
    return;
  }
  touch(path.join(forgeDir(run.root), 'last-user-input'));
  clearAwaiting(run.root);
  if (run.state.active) emit(run.root, 'user_message', { text: truncate(input.prompt || '', 600) });
}

// Subagent transcripts live beside the session transcript: <session>/subagents/agent-<id>.jsonl.
// The dashboard reads them to show what a running agent is saying and doing.
function recordTranscriptDir(root, transcriptPath, isMain = false) {
  if (!transcriptPath) return;
  const dir = normalizePath(path.join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents'));
  const file = path.join(forgeDir(root), 'transcripts.json');
  const known = readJson(file, { dirs: [] });
  const main = normalizePath(transcriptPath);
  if (known.dirs.includes(dir) && (!isMain || known.main === main)) return;
  if (!known.dirs.includes(dir)) known.dirs.unshift(dir);
  known.dirs = known.dirs.slice(0, 20);
  if (isMain) known.main = main;
  writeJson(file, known);
}

// Forge agents that are genuinely still working: started, not stopped, and their transcript
// written to recently. A lost "stopped" event must never let the orchestrator wait forever.
function liveAgents(root) {
  const agents = readJson(agentsFile(root), { calls: {} });
  const dirs = readJson(path.join(forgeDir(root), 'transcripts.json'), { dirs: [] }).dirs;
  const now = Date.now();
  return Object.values(agents.calls || {}).filter((c) => {
    if (c.endedAt || !c.startedAt || now - c.startedAt > 6 * 3600 * 1000) return false;
    if (!c.agentId) return now - c.startedAt < 2 * 60 * 1000;
    for (const dir of dirs) {
      try {
        return now - fs.statSync(path.join(dir, `agent-${c.agentId}.jsonl`)).mtimeMs < 15 * 60 * 1000;
      } catch {
        // Not in this session folder; try the next.
      }
    }
    return now - c.startedAt < 20 * 60 * 1000;
  });
}

const SLEEP_POLL = /(^|[\s;&|(])(sleep\s+\d|Start-Sleep\b|timeout(\.exe)?\s+\/t\b)|\b(while|until)\b[\s\S]*\bsleep\b/i;

function onSubagentStart(input) {
  const run = resolveRun(input);
  if (!run || !run.state.active) return;
  const { root } = run;
  const type = input.agent_type;
  // Early link so the agent's first tool calls are attributed; only when it can't be wrong.
  // With several agents of one type starting together, wait for the Agent result instead.
  const id = withAgents(root, (d) => {
    if (d.links[input.agent_id]) return d.links[input.agent_id];
    const pending = Object.entries(d.calls).filter(([, c]) => !c.agentId && !c.endedAt && c.agentType === type);
    if (pending.length !== 1) return null;
    const [match] = pending[0];
    d.calls[match].agentId = input.agent_id;
    d.links[input.agent_id] = match;
    return match;
  });
  if (id) emit(root, 'agent_link', { id, agentId: input.agent_id, agentType: type });
  else emit(root, 'agent_seen', { agentId: input.agent_id, agentType: type });
  recordTranscriptDir(root, input.transcript_path);
  if (type && type.startsWith('forge-')) {
    out({
      hookSpecificOutput: {
        hookEventName: 'SubagentStart',
        additionalContext: `You are part of a Forge run in ${normalizePath(root)}. Run forge commands from inside that folder (cd there first). Before writing anything a person will read, follow ${normalizePath(path.join(FORGE_HOME, 'style', 'STYLE.md'))}. Edits that add TODOs, placeholders, stubs, AI-sounding prose or secrets are rejected automatically. `
          + '`forge check` runs one check at a time per project, so yours may wait for another agent\'s to finish: give that Bash call a timeout of 600000 ms. '
          + 'If Claude Code moves a command to the background, wait for its output file to show the result before you finish; once you stop, nobody reads it. '
          + 'Other agents may be building in the same project, so prefer `forge check` over running the build or test commands yourself in parallel.'
          + reviewRunContext(run.state, type)
          + learnedContext(root, type),
      },
    });
  }
}

// In a review run the code under review was written before Forge started, so "the changes" means
// everything the branch changed since it split off its base, not just what is uncommitted.
function reviewRunContext(state, type) {
  const r = state.review;
  if (!r) return '';
  const base = r.mergeBase.slice(0, 12);
  const lines = [
    `\n\nThis is a review run. The user wrote the code on branch ${r.branch}; Forge reviews it and fixes what the reviews find. `
      + `The code under review is everything that changed since the branch split off ${r.baseRef}: \`git diff ${base}\` shows it, committed or not, `
      + `\`git log ${base}..HEAD\` lists the branch's commits, and \`git status\` shows untracked files, which are part of it too. `
      + 'Plain `git diff` shows only uncommitted edits, so always diff against that base. Read each changed file in full, not only the hunks. '
      + 'The spec describes what the branch is meant to do; there is no implementer brief for the original work.',
  ];
  if (type === 'forge-implementer') {
    lines.push('You are here only to fix review findings. Keep each fix as small as it can be, match the style of the code around it, and don\'t rewrite or refactor beyond what a finding asks for. The branch is the user\'s work.');
  }
  if (type === 'forge-explorer') {
    lines.push('Besides the usual sections, add one called "The branch" to context.md: what the branch seems meant to do, judged from the code and the commit messages; its changes grouped into areas of related files, with every changed file in exactly one area; and anything that looks unfinished or out of place.');
  }
  if (type === 'forge-architect') {
    lines.push('Don\'t design or scaffold anything. Describe the design the branch already has in design.md, write conventions.md from the existing code, and put the project\'s real build, lint, typecheck and test commands in checks.json.');
  }
  return lines.join(' ');
}

// What the user taught Forge in earlier retros, for this agent's role. Specialists also get the
// list of specialist briefs so they can find theirs.
function learnedContext(root, type) {
  const parts = [];
  const role = roleOf(type);
  const guidance = role ? guidanceFor(root, role) : '';
  if (guidance) parts.push(`The user asked for this in earlier retros. It takes priority over your defaults:\n${guidance.slice(0, 8000)}`);
  if (SPECIALIST_TYPES.has(type)) {
    const briefs = [...specialists(root).values()].map((s) => `- ${s.name}: ${normalizePath(s.brief)}`);
    parts.push(`Specialist briefs. Your task description names your specialty ("<TASK>: <name> review"); read that brief first:\n${briefs.join('\n') || '- none recorded'}`);
  }
  return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

// The review kind an agent owes a verdict for. Specialists share two agent types, so their kind
// comes from the description the orchestrator gave them ("T3: perf review").
function reviewKindOf(type, call) {
  if (KIND_FOR[type]) return KIND_FOR[type];
  if (!SPECIALIST_TYPES.has(type)) return null;
  return String(call?.description || '').match(/:\s*([a-z][a-z0-9-]*)\s+review\b/i)?.[1]?.toLowerCase() || null;
}

function onSubagentStop(input) {
  const run = resolveRun(input);
  if (!run || !run.state.active) return;
  const { root } = run;
  const agents = readJson(agentsFile(root), { calls: {}, links: {} });
  const id = agents.links[input.agent_id];
  const call = id ? agents.calls[id] : null;
  const kind = reviewKindOf(input.agent_type, call);

  // An agent whose check went to the background must stay for the result: once it stops,
  // nobody reads that output and the orchestrator is left waiting on nothing.
  const bg = agents.bgChecks?.[input.agent_id];
  if (bg && Date.now() - bg.at < 45 * 60 * 1000 && checkInFlight(root, bg.since)) {
    emit(root, 'agent_held', { agentId: input.agent_id, reason: 'check-running', output: bg.output });
    out({
      decision: 'block',
      reason: `Your forge check is still running in the background, so don't finish yet: once you stop, nobody reads its result. `
        + `Wait for it here. Read ${normalizePath(bg.output)} every minute or so (\`sleep 60\` between reads is fine) until the check report appears, then act on the result and report back.`,
    });
    return;
  }

  // A reviewer must leave a verdict behind; otherwise the orchestrator has nothing to gate on.
  if (kind && call?.task && !input.stop_hook_active) {
    const tasks = readJson(path.join(forgeDir(root), 'tasks.json'), { tasks: [] });
    const t = tasks.tasks.find((x) => x.id === call.task);
    const r = t?.reviews?.[kind];
    if (t && (!r || r.at < call.startedAt)) {
      emit(root, 'hook_block', { agentId: input.agent_id, kinds: ['missing-verdict'], detail: `${input.agent_type} tried to finish without recording a ${kind} verdict for ${call.task}.` });
      out({
        decision: 'block',
        reason: `Record your verdict before finishing: node "${normalizePath(path.join(FORGE_HOME, 'bin', 'forge.mjs'))}" review ${call.task} ${kind} pass|fail --file .forge/reviews/${call.task}-${kind}.md`,
      });
    }
  }
  if (id) {
    withAgents(root, (d) => {
      if (d.calls[id]) d.calls[id].endedAt = Date.now();
    });
  }
  emit(root, 'agent_end', {
    id,
    agentId: input.agent_id,
    agentType: input.agent_type,
    ok: true,
    summary: truncate(input.last_assistant_message || '', 3000),
    source: 'SubagentStop',
  });
}

function countLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').length;
  } catch {
    return 0;
  }
}

function onStop(input) {
  const run = resolveRun(input);
  if (!run) return;
  const { root, state } = run;
  const dir = forgeDir(root);
  const said = String(input.last_assistant_message || '').trim();

  // The turn after `forge finish` ends with the orchestrator's final report; keep exactly one copy.
  if (!state.active) {
    if (state.phase === 'done' && said && !fs.existsSync(path.join(dir, 'report-captured'))) {
      touch(path.join(dir, 'report-captured'));
      emit(root, 'orch_message', { text: truncate(said, 20000), final: true, phase: 'done' });
    }
    return;
  }
  // What the orchestrator told the user at the end of this turn (questions, the spec playback, updates).
  if (said && !input.stop_hook_active) emit(root, 'orch_message', { text: truncate(said, 20000), phase: state.phase });

  recordTranscriptDir(root, input.transcript_path, true);

  // Background agents report back by waking the orchestrator, so idling while they work is
  // correct; blocking here only pushes it into sleep loops the dashboard can't see into.
  const live = liveAgents(root);
  if (live.length) {
    writeJson(path.join(dir, 'stop.json'), { lastCount: -1, stalls: 0 });
    emit(root, 'waiting_on_agents', { count: live.length, tasks: [...new Set(live.map((c) => c.task).filter(Boolean))] });
    return;
  }

  // No agent is working, but a quality check is. If it's the orchestrator's own, Claude Code wakes
  // it when the check ends. If not, the agent that started it is gone, so have the orchestrator
  // pick up the result itself: its `forge check` queues behind the running one and then reuses it.
  const inflight = checkInFlight(root);
  if (inflight) {
    writeJson(path.join(dir, 'stop.json'), { lastCount: -1, stalls: 0 });
    const mine = readJson(agentsFile(root), {}).bgChecks?.main;
    if (mine && checkInFlight(root, mine.since)) {
      emit(root, 'waiting_on_agents', { count: 0, tasks: [], check: true });
      return;
    }
    emit(root, 'stop_blocked', { phase: state.phase, reason: 'check-running' });
    out({
      decision: 'block',
      reason: `A forge check is still running in ${normalizePath(root)} (started ${Math.round((Date.now() - inflight.at) / 60000)} min ago), `
        + 'and no agent is waiting for its result. Run `forge check` yourself with a Bash timeout of 600000 ms: it waits for the running check, then gives you the result. '
        + 'If Claude Code moves that command to the background, end your turn; you are woken when it finishes.',
    });
    return;
  }

  if (['discover', 'interview', 'spec', 'retro'].includes(state.phase) || state.awaitingUser) {
    emit(root, 'idle', { phase: state.phase, waitingFor: state.awaitingUser?.question || 'your reply' });
    return;
  }

  const stopFile = path.join(dir, 'stop.json');
  const stop = readJson(stopFile, { lastCount: -1, stalls: 0 });
  const count = countLines(path.join(dir, 'events.jsonl'));
  stop.stalls = count <= stop.lastCount + 2 ? stop.stalls + 1 : 0;
  stop.lastCount = count + 1;
  if (stop.stalls >= 3) {
    writeJson(stopFile, { lastCount: -1, stalls: 0 });
    emit(root, 'stalled', { phase: state.phase, detail: 'The orchestrator stopped three times without making progress. Handing back to you.' });
    return;
  }
  writeJson(stopFile, stop);

  const tasks = readJson(path.join(dir, 'tasks.json'), { tasks: [] }).tasks;
  const open = tasks.filter((t) => t.status !== 'done');
  const lines = open.slice(0, 12).map((t) => {
    const missing = reviewKindsFor(root, t).filter((k) => {
      const r = t.reviews?.[k];
      return !r || r.verdict !== 'pass' || r.at < (t.lastFixAt || 0);
    });
    return `  ${t.id} ${t.status}${missing.length ? ` (reviews needed: ${missing.join(', ')})` : ''}: ${t.title}`;
  });
  const reason = [
    `The Forge run in ${normalizePath(root)} is not finished (phase: ${state.phase}).`,
    open.length ? `Open tasks:\n${lines.join('\n')}` : 'All tasks are done; run the FINAL reviews and `forge finish`.',
    'Continue the Forge loop: pick the next actionable task, dispatch the right subagent, gate it, record progress.',
    'If you are truly blocked on the user, run `forge ask "<question>"`, ask it, then end your turn.',
  ].join('\n');
  emit(root, 'stop_blocked', { phase: state.phase, open: open.length });
  out({ decision: 'block', reason });
}

function onSessionStart(input) {
  if (!['compact', 'resume', 'clear'].includes(input.source)) return;
  const run = resolveRun(input);
  if (!run || !run.state.active) return;
  emit(run.root, 'context_reset', { source: input.source });
  out({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `A Forge run is active in ${normalizePath(run.root)} (phase ${run.state.phase}). Re-read ${normalizePath(path.join(path.dirname(FORGE_HOME), 'skills', 'forge', 'SKILL.md'))}, then run \`node "${normalizePath(path.join(FORGE_HOME, 'bin', 'forge.mjs'))}" status\` and the .forge/ files before continuing.`,
    },
  });
}

const input = readStdin();
try {
  switch (EVENT) {
    case 'PreToolUse': onPreToolUse(input); break;
    case 'PostToolUse': onPostToolUse(input); break;
    case 'UserPromptSubmit': onUserPromptSubmit(input); break;
    case 'SubagentStart': onSubagentStart(input); break;
    case 'SubagentStop': onSubagentStop(input); break;
    case 'Stop': onStop(input); break;
    case 'SessionStart': onSessionStart(input); break;
    default: break;
  }
} catch (err) {
  // A bug in Forge must never break the user's session; log it and let the tool proceed.
  try {
    fs.appendFileSync(path.join(FORGE_HOME, 'hook-errors.log'), `${new Date().toISOString()} ${EVENT} ${err.stack}\n`);
  } catch {
    // Nowhere left to report the failure.
  }
}
process.exit(0);
