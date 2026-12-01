// Runs every quality gate for a project and records the result in .forge/last-check.json.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { forgeDir, readJson, writeJson, emit, walkFiles, truncate } from './util.mjs';
import { scanFile, newFindings, relKey } from './scan.mjs';

function has(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(probe, [cmd], { stdio: 'ignore', shell: false }).status === 0;
}

function exists(root, ...names) {
  return names.some((n) => fs.existsSync(path.join(root, n)));
}

function findByExt(root, exts, depth = 2) {
  const found = [];
  const visit = (dir, d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && exts.some((x) => e.name.endsWith(x))) found.push(path.join(dir, e.name));
      else if (e.isDirectory() && d > 0 && !e.name.startsWith('.') && e.name !== 'node_modules') visit(path.join(dir, e.name), d - 1);
    }
  };
  visit(root, depth);
  return found;
}

// Used only when the architect has not written .forge/checks.json.
export function detectChecks(root) {
  const checks = [];
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg) {
    const runner = exists(root, 'pnpm-lock.yaml') ? 'pnpm' : exists(root, 'yarn.lock') ? 'yarn' : 'npm';
    const run = (s) => (runner === 'npm' ? `npm run ${s}` : `${runner} ${s}`);
    const scripts = pkg.scripts || {};
    for (const [name, kind] of [['format:check', 'format'], ['lint', 'lint'], ['typecheck', 'typecheck'], ['type-check', 'typecheck'], ['build', 'build'], ['test', 'test']]) {
      if (scripts[name] && !/no test specified/.test(scripts[name])) checks.push({ name, kind, cmd: run(name) });
    }
    if (!scripts.typecheck && !scripts['type-check'] && exists(root, 'tsconfig.json')) {
      checks.push({ name: 'tsc', kind: 'typecheck', cmd: 'npx --no-install tsc --noEmit' });
    }
    if (exists(root, 'package-lock.json')) checks.push({ name: 'npm audit', kind: 'audit', cmd: 'npm audit --audit-level=high --omit=dev' });
  }
  if (exists(root, 'pyproject.toml', 'requirements.txt', 'setup.py')) {
    if (has('ruff')) {
      checks.push({ name: 'ruff format', kind: 'format', cmd: 'ruff format --check .' });
      checks.push({ name: 'ruff', kind: 'lint', cmd: 'ruff check .' });
    }
    if (has('mypy') && exists(root, 'mypy.ini', 'pyproject.toml')) checks.push({ name: 'mypy', kind: 'typecheck', cmd: 'mypy .' });
    if (has('pytest')) checks.push({ name: 'pytest', kind: 'test', cmd: 'pytest -q' });
    if (has('pip-audit') && exists(root, 'requirements.txt')) checks.push({ name: 'pip-audit', kind: 'audit', cmd: 'pip-audit -r requirements.txt' });
  }
  const dotnet = findByExt(root, ['.sln', '.csproj']);
  if (dotnet.length && has('dotnet') && !exists(root, 'ProjectSettings')) {
    checks.push({ name: 'dotnet build', kind: 'build', cmd: 'dotnet build --nologo -warnaserror' });
    checks.push({ name: 'dotnet test', kind: 'test', cmd: 'dotnet test --nologo' });
  }
  if (exists(root, 'Cargo.toml') && has('cargo')) {
    checks.push({ name: 'cargo clippy', kind: 'lint', cmd: 'cargo clippy -- -D warnings' });
    checks.push({ name: 'cargo test', kind: 'test', cmd: 'cargo test' });
  }
  if (exists(root, 'go.mod') && has('go')) {
    checks.push({ name: 'go vet', kind: 'lint', cmd: 'go vet ./...' });
    checks.push({ name: 'go test', kind: 'test', cmd: 'go test ./...' });
  }
  return checks;
}

function securityTools(root) {
  const tools = [];
  if (has('semgrep')) tools.push({ name: 'semgrep', kind: 'security', cmd: 'semgrep scan --config auto --error --quiet --exclude .forge' });
  if (has('gitleaks')) {
    const git = fs.existsSync(path.join(root, '.git'));
    tools.push({ name: 'gitleaks', kind: 'security', cmd: git ? 'gitleaks git --no-banner --redact .' : 'gitleaks dir --no-banner --redact .' });
  }
  return tools;
}

// Output goes straight to the run's log file while the command runs, so the dashboard can show
// a build or test suite as it happens instead of only after it finishes.
function runCommand(root, check, logFile) {
  const started = Date.now();
  fs.appendFileSync(logFile, `\n### ${check.name}\n$ ${check.cmd}\n`);
  const from = fs.statSync(logFile).size;
  const fd = fs.openSync(logFile, 'a');
  let r;
  try {
    r = spawnSync(check.cmd, {
      cwd: path.resolve(root, check.cwd || '.'),
      shell: true,
      stdio: ['ignore', fd, fd],
      timeout: (check.timeoutSec || 900) * 1000,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      windowsHide: true,
    });
  } finally {
    fs.closeSync(fd);
  }
  const size = fs.statSync(logFile).size;
  const keep = Math.min(size - from, 64 * 1024);
  const buf = Buffer.alloc(keep);
  const rfd = fs.openSync(logFile, 'r');
  fs.readSync(rfd, buf, 0, keep, size - keep);
  fs.closeSync(rfd);
  const output = buf.toString('utf8').trim();
  const timedOut = r.error && r.error.code === 'ETIMEDOUT';
  return {
    name: check.name,
    kind: check.kind,
    cmd: check.cmd,
    ok: r.status === 0 && !timedOut,
    required: check.required !== false,
    durationMs: Date.now() - started,
    detail: timedOut ? `Timed out after ${check.timeoutSec || 900}s` : truncate(output.slice(-6000), 6000),
  };
}

function scanProject(root) {
  const placeholders = [];
  const prose = [];
  const secrets = [];
  const warnings = [];
  for (const file of walkFiles(root)) {
    const r = scanFile(file, root);
    if (!r) continue;
    const n = newFindings(root, r);
    const rel = relKey(root, file);
    const tag = (list) => list.map((h) => `${rel}:${h.n} [${h.rule}] ${h.text.trim().slice(0, 160)}`);
    placeholders.push(...tag(n.placeholders));
    prose.push(...tag(n.prose));
    secrets.push(...tag(n.secrets));
    warnings.push(...tag(n.warn));
  }
  const gate = (name, kind, list, hint) => ({
    name,
    kind,
    ok: list.length === 0,
    required: true,
    detail: list.length ? `${list.length} finding(s). ${hint}\n${list.slice(0, 80).join('\n')}` : 'Clean',
  });
  return {
    gates: [
      gate('placeholder scan', 'placeholders', placeholders, 'Replace every stub, TODO and elision with the real implementation.'),
      gate('prose scan', 'prose', prose, 'Rewrite in plain language. See STYLE.md.'),
      gate('secret scan', 'secrets', secrets, 'Move secrets to environment variables or a secrets store.'),
    ],
    warnings,
  };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// One check at a time per project. Parallel agents building into the same build directory
// corrupt each other's output and produce failures that have nothing to do with their code.
function acquireCheckLock(root, runId) {
  const lock = path.join(forgeDir(root), 'check.lock');
  const owner = path.join(lock, 'owner.json');
  let announced = false;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, runId, at: Date.now() }));
      return () => fs.rmSync(lock, { recursive: true, force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const held = readJson(owner, null);
    const stale = !held ? (Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs || 0) > 10000)
      : (!pidAlive(held.pid) || Date.now() - held.at > 3 * 3600 * 1000);
    if (stale) {
      fs.rmSync(lock, { recursive: true, force: true });
      continue;
    }
    if (!announced) {
      emit(root, 'check_queued', { runId, behind: held?.runId || null });
      process.stderr.write('forge: another check is running in this project; waiting for it to finish.\n');
      announced = true;
    }
    sleepSync(1500);
  }
}

// The check holding the lock, if one is genuinely running. With `since`, only a check that
// started at or after that moment counts as unfinished: once a run that new has written
// last-check.json, the caller's check is over.
export function checkInFlight(root, since = 0) {
  const last = readJson(path.join(forgeDir(root), 'last-check.json'), null);
  if (since && last && Number(last.runId) >= since) return null;
  const held = readJson(path.join(forgeDir(root), 'check.lock', 'owner.json'), null);
  if (!held || !pidAlive(held.pid) || Date.now() - held.at > 3 * 3600 * 1000) return null;
  return held;
}

function pruneCheckLogs(dir, keep = 12) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
}

// Size and modification time of every source file. Equal fingerprints mean the checks would see
// exactly the same code, so the previous result still holds. This catches edits made through
// shell commands too, which the edit hooks don't see.
function fingerprint(root) {
  const h = crypto.createHash('sha1');
  for (const f of walkFiles(root, { maxBytes: Infinity }).sort()) {
    try {
      const s = fs.statSync(f);
      h.update(`${relKey(root, f)}\0${s.size}\0${Math.floor(s.mtimeMs)}\n`);
    } catch {
      // Deleted while walking; it's absent from the fingerprint either way.
    }
  }
  return h.digest('hex');
}

export function runChecks(root, { quick = false } = {}) {
  const runId = String(Date.now());
  const release = acquireCheckLock(root, runId);
  try {
    const fp = fingerprint(root);
    const last = readJson(path.join(forgeDir(root), 'last-check.json'));
    if (last?.fingerprint === fp && !last.quick) {
      emit(root, 'check_reused', { runId, from: last.runId || null, ok: last.ok, quick });
      process.stderr.write(`forge: no files changed since the last full check (${new Date(last.startedAt || last.at).toLocaleTimeString()}); reusing its result.\n`);
      return { ...last, reused: true };
    }
    return runChecksLocked(root, quick, runId, fp);
  } finally {
    release();
  }
}

function runChecksLocked(root, quick, runId, fp) {
  const started = Date.now();
  const logDir = path.join(forgeDir(root), 'check-output');
  fs.mkdirSync(logDir, { recursive: true });
  pruneCheckLogs(logDir);
  const logFile = path.join(logDir, `${runId}.log`);
  fs.writeFileSync(logFile, `Forge ${quick ? 'quick ' : ''}check started ${new Date(started).toLocaleString()}\n`);

  const configured = readJson(path.join(forgeDir(root), 'checks.json'));
  const projectChecks = Array.isArray(configured?.checks) ? configured.checks : detectChecks(root);
  const commands = [...projectChecks, ...(quick ? [] : securityTools(root))]
    .filter((c) => !quick || ['lint', 'typecheck', 'format'].includes(c.kind));
  const total = 3 + commands.length;
  emit(root, 'check_start', { quick, runId, total, gates: ['placeholder scan', 'prose scan', 'secret scan', ...commands.map((c) => c.name)] });
  const results = [];

  const scan = scanProject(root);
  for (const g of scan.gates) {
    results.push(g);
    emit(root, 'gate', { name: g.name, kind: g.kind, ok: g.ok, runId, detail: truncate(g.detail, 1500) });
  }

  commands.forEach((check, i) => {
    emit(root, 'gate_start', { name: check.name, kind: check.kind, runId, index: 3 + i, total });
    const r = runCommand(root, check, logFile);
    results.push(r);
    emit(root, 'gate', { name: r.name, kind: r.kind, ok: r.ok, runId, durationMs: r.durationMs, detail: truncate(r.detail, 1500) });
  });

  const missing = [];
  if (!quick) {
    const kinds = new Set(projectChecks.map((c) => c.kind));
    const hasCode = walkFiles(root).some((f) => /\.(js|jsx|ts|tsx|mjs|py|cs|go|rs|java|kt|rb|php|cpp|c|swift)$/.test(f));
    if (hasCode && !kinds.has('test')) missing.push('No test command configured in .forge/checks.json.');
    if (hasCode && !kinds.has('lint')) missing.push('No lint command configured in .forge/checks.json.');
    if (!has('semgrep')) missing.push('semgrep is not installed, so only the AI security review covers code patterns.');
    if (!has('gitleaks')) missing.push('gitleaks is not installed; the built-in secret scan is used instead.');
  }

  const failed = results.filter((r) => !r.ok && r.required);
  const summary = {
    ok: failed.length === 0 && !missing.some(blocksCheck),
    quick,
    runId,
    fingerprint: fp,
    startedAt: started,
    at: Date.now(),
    durationMs: Date.now() - started,
    results,
    warnings: scan.warnings.slice(0, 200),
    missing,
  };
  if (!quick) writeJson(path.join(forgeDir(root), 'last-check.json'), summary);
  fs.appendFileSync(logFile, `\nForge check ${summary.ok ? 'passed' : 'failed'} in ${Math.round(summary.durationMs / 1000)}s\n`);
  emit(root, 'check_end', {
    runId,
    quick,
    ok: summary.ok,
    passed: results.filter((r) => r.ok).length,
    failed: failed.map((r) => r.name),
    missing,
    warnings: scan.warnings.length,
  });
  return summary;
}

// A missing test or lint gate fails the check; the other notes are advice.
const blocksCheck = (m) => m.startsWith('No test') || m.startsWith('No lint');

export function formatReport(summary) {
  const lines = [];
  lines.push(summary.ok ? 'FORGE CHECK: PASS' : 'FORGE CHECK: FAIL');
  if (summary.reused) lines.push(`  (result of the full check at ${new Date(summary.startedAt || summary.at).toLocaleTimeString()}; no files have changed since)`);
  for (const r of summary.results) {
    lines.push(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.durationMs ? ` (${Math.round(r.durationMs / 1000)}s)` : ''}`);
  }
  for (const m of summary.missing) lines.push(`  ${blocksCheck(m) ? 'FAIL' : 'note'} ${m}${blocksCheck(m) ? ' Every project with code needs one.' : ''}`);
  for (const r of summary.results.filter((x) => !x.ok)) {
    lines.push('', `--- ${r.name} ---`, r.cmd ? `$ ${r.cmd}` : '', r.detail);
  }
  if (summary.warnings.length) {
    lines.push('', `--- prose warnings (${summary.warnings.length}, for the prose reviewer; not blocking) ---`);
    lines.push(...summary.warnings.slice(0, 40));
  }
  return lines.filter((l) => l !== undefined).join('\n');
}
