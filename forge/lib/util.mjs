import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const FORGE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REGISTRY = path.join(FORGE_HOME, 'registry.json');
export const DASHBOARD_PORT = Number(process.env.FORGE_PORT || 4477);

export function forgeDir(root) {
  return path.join(root, '.forge');
}

export function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  for (;;) {
    if (fs.existsSync(path.join(dir, '.forge', 'state.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// On Windows, rename fails with EPERM/EBUSY while another process has the target open,
// which happens when parallel agents fire hooks at the same moment. Retry briefly.
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt >= 40) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      sleepSync(15 + Math.random() * 35);
    }
  }
}

// Serialises read-modify-write cycles on a file across processes with a lock directory.
export function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        // The lock was released between the failed mkdir and the stat; just retry.
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
      sleepSync(10 + Math.random() * 20);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function truncate(text, max) {
  if (text == null) return '';
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function emit(root, type, data = {}) {
  const line = JSON.stringify({ ts: Date.now(), type, ...data });
  fs.mkdirSync(forgeDir(root), { recursive: true });
  fs.appendFileSync(path.join(forgeDir(root), 'events.jsonl'), `${line}\n`);
}

export function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

export function registerProject(root, name) {
  const reg = readJson(REGISTRY, { projects: [] });
  const key = normalizePath(root);
  reg.projects = reg.projects.filter((p) => p.root !== key);
  reg.projects.unshift({ root: key, name, updated: Date.now() });
  reg.projects = reg.projects.slice(0, 50);
  writeJson(REGISTRY, reg);
}

export function homeDir() {
  return os.homedir();
}

export const IGNORED_DIRS = new Set([
  '.git', '.forge', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  '.svelte-kit', '.turbo', '.cache', '.venv', 'venv', 'env', '__pycache__', '.mypy_cache',
  '.pytest_cache', '.ruff_cache', 'target', 'bin', 'obj', 'Library', 'Temp', 'Logs',
  'UserSettings', '.idea', '.vs', '.vscode', 'vendor', '.gradle', 'Pods',
]);

export function walkFiles(root, { maxBytes = 1_000_000 } = {}) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) stack.push(full);
      } else if (e.isFile()) {
        try {
          if (fs.statSync(full).size <= maxBytes) files.push(full);
        } catch {
          // File vanished between readdir and stat; nothing to scan.
        }
      }
    }
  }
  return files;
}
