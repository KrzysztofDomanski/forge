#!/usr/bin/env node
// Installs Forge into ~/.claude: the forge runtime, the /forge skill, the forge-* subagents and
// the hooks in ~/.claude/settings.json. Hooks live in settings (not in the skill's frontmatter)
// because skill-scoped hooks don't fire for tool calls made inside subagents. They do nothing in
// sessions that haven't started a Forge run.
//   node install.mjs              install or update
//   node install.mjs --uninstall  remove everything Forge installed
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const FORGE_HOME = path.join(CLAUDE, 'forge');
const fwd = (p) => p.replace(/\\/g, '/');
const args = new Set(process.argv.slice(2));
const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'SessionStart'];
const KEEP = new Set(['registry.json', 'sessions', 'replay', 'dashboard.log', 'hook-errors.log']);

const vars = {
  '{{FORGE_HOME}}': fwd(FORGE_HOME),
  '{{FORGE}}': `node "${fwd(FORGE_HOME)}/bin/forge.mjs"`,
  '{{STYLE}}': `${fwd(FORGE_HOME)}/style/STYLE.md`,
};
const render = (text) => Object.entries(vars).reduce((t, [k, v]) => t.split(k).join(v), text);

// Writes a file by renaming a finished temp copy over it, so a hook or CLI call that runs during an
// install sees either the old file or the new one, never a missing or half-written file.
function replaceFile(dest, content) {
  const tmp = `${dest}.installing-${process.pid}`;
  fs.writeFileSync(tmp, content);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, dest);
      return;
    } catch (err) {
      // Windows refuses the rename while another process has the file open; it is released within moments.
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt >= 50) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// Copies `from` over `to` in place and returns the set of relative paths it wrote.
function syncDir(from, to, written = new Set(), rel = '') {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name);
    const d = path.join(to, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) syncDir(s, d, written, r);
    else {
      const content = fs.readFileSync(s);
      const same = fs.existsSync(d) && fs.readFileSync(d).equals(content);
      if (!same) replaceFile(d, content);
      written.add(r);
    }
  }
  return written;
}

// Removes installed files that no longer exist in the source, after the new ones are in place.
function pruneStale(dir, keep, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && KEEP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      pruneStale(full, keep, r);
      if (!fs.readdirSync(full).length) fs.rmdirSync(full);
    } else if (!keep.has(r)) fs.rmSync(full, { force: true });
  }
}

function hookCommand(event) {
  return `node "${fwd(FORGE_HOME)}/hooks/hook.mjs" ${event}`;
}

function isForgeHook(h) {
  return typeof h?.command === 'string' && h.command.includes('/forge/hooks/hook.mjs');
}

// Returns the backup path, or null when the settings were already correct and nothing was written.
function editSettings(fn) {
  const file = path.join(CLAUDE, 'settings.json');
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const settings = JSON.parse(raw);
  fn(settings);
  const next = `${JSON.stringify(settings, null, 2)}\n`;
  if (next === raw || JSON.stringify(settings) === JSON.stringify(JSON.parse(raw))) return null;
  const backup = `${file}.forge-backup-${Date.now()}`;
  if (fs.existsSync(file)) fs.writeFileSync(backup, raw);
  replaceFile(file, next);
  return backup;
}

function removeGlobalHooks(settings) {
  if (!settings.hooks) return;
  for (const event of Object.keys(settings.hooks)) {
    settings.hooks[event] = settings.hooks[event]
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isForgeHook(h)) }))
      .filter((g) => g.hooks.length);
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
}

function addGlobalHooks(settings) {
  removeGlobalHooks(settings);
  settings.hooks = settings.hooks || {};
  for (const event of HOOK_EVENTS) {
    const group = { hooks: [{ type: 'command', command: hookCommand(event), timeout: event === 'PostToolUse' ? 60 : 30 }] };
    if (event === 'PreToolUse' || event === 'PostToolUse') group.matcher = '*';
    settings.hooks[event] = [...(settings.hooks[event] || []), group];
  }
}

function hasGlobalHooks() {
  const s = JSON.parse(fs.readFileSync(path.join(CLAUDE, 'settings.json'), 'utf8') || '{}');
  return Object.values(s.hooks || {}).some((groups) => groups.some((g) => (g.hooks || []).some(isForgeHook)));
}

function uninstall() {
  const agentsDir = path.join(CLAUDE, 'agents');
  if (fs.existsSync(agentsDir)) {
    for (const f of fs.readdirSync(agentsDir)) if (/^forge-.*\.md$/.test(f)) fs.rmSync(path.join(agentsDir, f));
  }
  fs.rmSync(path.join(CLAUDE, 'skills', 'forge'), { recursive: true, force: true });
  fs.rmSync(FORGE_HOME, { recursive: true, force: true });
  if (fs.existsSync(path.join(CLAUDE, 'settings.json')) && hasGlobalHooks()) {
    const backup = editSettings(removeGlobalHooks);
    console.log(`Removed Forge hooks from settings.json (backup: ${backup})`);
  }
  console.log('Forge uninstalled. Project .forge/ folders were left in place.');
  console.log(`Your retro learnings were kept in ${path.join(CLAUDE, 'forge-learnings')}; delete that folder to drop them.`);
}

function install() {
  // Safe while a Forge run is in progress: every file is swapped in atomically and nothing is
  // deleted until the new version is complete.
  const written = syncDir(path.join(SRC, 'forge'), FORGE_HOME);
  replaceFile(path.join(FORGE_HOME, 'package.json'), '{ "type": "module", "private": true }\n');
  written.add('package.json');
  pruneStale(FORGE_HOME, written);

  const agentsDir = path.join(CLAUDE, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const agents = fs.readdirSync(path.join(SRC, 'agents')).filter((f) => f.endsWith('.md'));
  for (const f of agents) {
    replaceFile(path.join(agentsDir, f), render(fs.readFileSync(path.join(SRC, 'agents', f), 'utf8')));
  }
  for (const f of fs.readdirSync(agentsDir)) {
    if (/^forge-.*\.md$/.test(f) && !agents.includes(f)) fs.rmSync(path.join(agentsDir, f));
  }

  const skillDir = path.join(CLAUDE, 'skills', 'forge');
  fs.mkdirSync(skillDir, { recursive: true });
  replaceFile(path.join(skillDir, 'SKILL.md'), render(fs.readFileSync(path.join(SRC, 'skills', 'forge', 'SKILL.md'), 'utf8')));

  const backup = editSettings(addGlobalHooks);

  console.log(`Installed Forge to ${FORGE_HOME}`);
  console.log(`  skill:  ${path.join(skillDir, 'SKILL.md')}  (type /forge in Claude Code)`);
  console.log(`  agents: ${agents.map((a) => a.replace('.md', '')).join(', ')}`);
  console.log(`  hooks:  ${backup ? `added to ${path.join(CLAUDE, 'settings.json')} (backup: ${backup})` : 'already in settings.json, unchanged'}; idle outside Forge runs`);
}

if (args.has('--uninstall')) uninstall();
else install();
