#!/usr/bin/env node
// Local-only dashboard server. Streams .forge/events.jsonl of registered runs over SSE.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGISTRY, DASHBOARD_PORT, FORGE_HOME, readJson, forgeDir } from '../lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(HERE, 'index.html');

function knownRoot(project) {
  const reg = readJson(REGISTRY, { projects: [] });
  const norm = String(project || '').replace(/\\/g, '/').toLowerCase();
  const hit = reg.projects.find((p) => p.root.toLowerCase() === norm);
  return hit ? hit.root : null;
}

function runs() {
  const reg = readJson(REGISTRY, { projects: [] });
  return reg.projects
    .map((p) => {
      const state = readJson(path.join(forgeDir(p.root), 'state.json'));
      if (!state) return null;
      return { root: p.root, name: state.name, phase: state.phase, active: state.active, mode: state.mode, startedAt: state.startedAt, updatedAt: state.updatedAt };
    })
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function streamEvents(req, res, root) {
  const file = path.join(forgeDir(root), 'events.jsonl');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  let offset = 0;
  let carry = '';
  const send = () => {
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size < offset) {
      offset = 0;
      carry = '';
      res.write('event: reset\ndata: {}\n\n');
    }
    if (size === offset) return;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = size;
    const text = carry + buf.toString('utf8');
    const lines = text.split('\n');
    carry = lines.pop();
    const batch = lines.filter((l) => l.trim());
    if (batch.length) res.write(`data: [${batch.join(',')}]\n\n`);
  };
  send();
  const timer = setInterval(send, 400);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(timer);
    clearInterval(keepAlive);
  });
}

// Only the run's planning documents and review files are readable; nothing else in the project.
const READABLE = /^(context(-[\w-]+)?\.md|retro\.md|specialists\/[\w-]+\.md|spec\.md|design\.md|conventions\.md|tasks\.json|checks\.json|reviews\/[\w.-]+\.md)$/;

function sendFile(res, root, rel) {
  const name = String(rel || '').replace(/\\/g, '/').replace(/^\.forge\//, '');
  if (!READABLE.test(name)) {
    res.writeHead(403);
    return res.end('Not readable');
  }
  const base = path.resolve(forgeDir(root));
  const file = path.resolve(base, name);
  if (!file.startsWith(base + path.sep)) {
    res.writeHead(403);
    return res.end('Not readable');
  }
  fs.readFile(file, 'utf8', (err, text) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(text);
  });
}

function listFiles(res, root) {
  const base = forgeDir(root);
  const out = [];
  for (const f of ['context.md', 'spec.md', 'design.md', 'conventions.md', 'checks.json', 'tasks.json', 'retro.md']) {
    try {
      out.push({ path: f, mtime: fs.statSync(path.join(base, f)).mtimeMs });
    } catch {
      // Not written yet in this run.
    }
  }
  try {
    for (const f of fs.readdirSync(base)) if (/^context-[\w-]+\.md$/.test(f)) out.push({ path: f, mtime: fs.statSync(path.join(base, f)).mtimeMs });
    for (const f of fs.readdirSync(path.join(base, 'reviews'))) {
      if (f.endsWith('.md')) out.push({ path: `reviews/${f}`, mtime: fs.statSync(path.join(base, 'reviews', f)).mtimeMs });
    }
  } catch {
    // No reviews folder yet.
  }
  try {
    for (const f of fs.readdirSync(path.join(base, 'specialists'))) {
      if (/^[\w-]+\.md$/.test(f)) out.push({ path: `specialists/${f}`, mtime: fs.statSync(path.join(base, 'specialists', f)).mtimeMs });
    }
  } catch {
    // No project specialists recorded.
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(out));
}

// ---------------------------------------------------------------- live agent transcripts
// Shows what an agent says and does: its text, tool calls and short previews of results.
// Its private reasoning (thinking blocks) is never sent.
const CLAUDE_PROJECTS = path.join(FORGE_HOME, '..', 'projects');
const logCache = new Map();
const pathCache = new Map();

function agentBelongsToRun(root, agentId) {
  if (agentId === 'main') return true;
  const a = readJson(path.join(forgeDir(root), 'agents.json'), { calls: {}, links: {} });
  return !!a.links?.[agentId] || Object.values(a.calls || {}).some((c) => c.agentId === agentId);
}

function findTranscript(root, agentId) {
  if (agentId === 'main') {
    // The orchestrator's own session transcript; only ever a file under Claude's projects folder.
    const main = readJson(path.join(forgeDir(root), 'transcripts.json'), {}).main;
    if (!main) return null;
    const abs = path.resolve(main);
    return abs.startsWith(path.resolve(CLAUDE_PROJECTS) + path.sep) && abs.endsWith('.jsonl') && fs.existsSync(abs) ? abs : null;
  }
  if (pathCache.has(agentId) && fs.existsSync(pathCache.get(agentId))) return pathCache.get(agentId);
  const name = `agent-${agentId}.jsonl`;
  const known = readJson(path.join(forgeDir(root), 'transcripts.json'), { dirs: [] }).dirs;
  for (const dir of known) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return pathCache.set(agentId, f).get(agentId);
  }
  // Runs started before transcripts.json existed: look through this machine's Claude projects.
  try {
    for (const proj of fs.readdirSync(CLAUDE_PROJECTS)) {
      const pdir = path.join(CLAUDE_PROJECTS, proj);
      let sessions = [];
      try { sessions = fs.readdirSync(pdir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
      for (const s of sessions) {
        const f = path.join(pdir, s.name, 'subagents', name);
        if (fs.existsSync(f)) return pathCache.set(agentId, f).get(agentId);
      }
    }
  } catch {
    // No Claude projects folder on this machine.
  }
  return null;
}

function summarizeInput(name, input = {}, root) {
  const rel = (p) => String(p).replace(/\\/g, '/').replace(`${root.replace(/\\/g, '/')}/`, '');
  if (input.file_path || input.notebook_path) return rel(input.file_path || input.notebook_path);
  if ((name === 'Bash' || name === 'PowerShell') && input.command) return input.description ? `${input.description}\n$ ${input.command}` : `$ ${input.command}`;
  if (input.pattern) return `${input.pattern}${input.path ? ` in ${rel(input.path)}` : ''}`;
  return input.description || input.url || input.query || input.prompt || JSON.stringify(input).slice(0, 300);
}

function resultText(c) {
  const v = c.content;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x.text || (x.type === 'image' ? '[image]' : ''))).join('\n');
  return '';
}

function parseLines(lines, root, entry) {
  for (const raw of lines) {
    let l;
    try { l = JSON.parse(raw); } catch { continue; }
    const ts = l.timestamp ? Date.parse(l.timestamp) : null;
    if (l.type === 'api-request') {
      entry.state = { state: 'thinking', since: ts || Date.now() };
    } else if (l.type === 'assistant' && Array.isArray(l.message?.content)) {
      for (const c of l.message.content) {
        if (c.type === 'text' && c.text?.trim()) entry.items.push({ kind: 'say', ts, text: c.text.slice(0, 8000) });
        if (c.type === 'tool_use' && c.name === 'SubagentHandback') {
          // The agent's final report to the orchestrator: show it as text, not as a tool call.
          entry.items.push({ kind: 'say', ts, text: String(c.input?.message || c.input?.report || '').slice(0, 8000), handback: true });
        } else if (c.type === 'tool_use') {
          entry.items.push({ kind: 'tool', ts, id: c.id, name: c.name, summary: String(summarizeInput(c.name, c.input, root)).slice(0, 1200) });
          entry.state = { state: 'tool', since: ts || Date.now(), tool: c.name };
        }
      }
    } else if (l.type === 'user' && Array.isArray(l.message?.content)) {
      for (const c of l.message.content) {
        if (c.type !== 'tool_result') continue;
        const t = resultText(c);
        entry.items.push({ kind: 'result', ts, id: c.tool_use_id, error: !!c.is_error, preview: t.slice(0, 1500), lines: t.split('\n').length });
      }
      entry.state = { state: 'thinking', since: ts || Date.now() };
    }
  }
  if (entry.items.length > 1200) entry.items = entry.items.slice(-1000);
}

function agentLog(res, root, agentId) {
  if (!(agentId === 'main' || /^[\w-]{6,64}$/.test(agentId || '')) || !agentBelongsToRun(root, agentId)) {
    res.writeHead(404);
    return res.end('Unknown agent');
  }
  const file = findTranscript(root, agentId);
  if (!file) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ items: [], state: null, missing: true }));
  }
  let entry = logCache.get(file);
  const size = fs.statSync(file).size;
  if (!entry || size < entry.offset) entry = { offset: 0, carry: '', items: [], state: null };
  if (size > entry.offset) {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - entry.offset);
    fs.readSync(fd, buf, 0, buf.length, entry.offset);
    fs.closeSync(fd);
    entry.offset = size;
    const lines = (entry.carry + buf.toString('utf8')).split('\n');
    entry.carry = lines.pop();
    parseLines(lines, root, entry);
  }
  logCache.set(file, entry);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify({ items: entry.items.slice(-400), total: entry.items.length, state: entry.state, mtime: fs.statSync(file).mtimeMs }));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname === '/api/runs') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(runs()));
  }
  if (url.pathname === '/api/check-log') {
    const root = knownRoot(url.searchParams.get('project'));
    const run = url.searchParams.get('run') || '';
    if (!root || !/^\d{10,16}$/.test(run)) {
      res.writeHead(404);
      return res.end('Unknown check run');
    }
    const file = path.join(forgeDir(root), 'check-output', `${run}.log`);
    let size;
    try { size = fs.statSync(file).size; } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ missing: true }));
    }
    const keep = Math.min(size, 160 * 1024);
    const buf = Buffer.alloc(keep);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, keep, size - keep);
    fs.closeSync(fd);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({ size, truncated: size > keep, text: buf.toString('utf8') }));
  }
  if (url.pathname === '/api/agent-log') {
    const root = knownRoot(url.searchParams.get('project'));
    if (!root) {
      res.writeHead(404);
      return res.end('Unknown project');
    }
    try {
      return agentLog(res, root, url.searchParams.get('agentId'));
    } catch (err) {
      res.writeHead(500);
      return res.end(String(err.message));
    }
  }
  if (url.pathname === '/api/file' || url.pathname === '/api/files') {
    const root = knownRoot(url.searchParams.get('project'));
    if (!root) {
      res.writeHead(404);
      return res.end('Unknown project');
    }
    return url.pathname === '/api/files' ? listFiles(res, root) : sendFile(res, root, url.searchParams.get('path'));
  }
  if (url.pathname === '/api/events') {
    const root = knownRoot(url.searchParams.get('project'));
    if (!root) {
      res.writeHead(404);
      return res.end('Unknown project');
    }
    return streamEvents(req, res, root);
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(INDEX));
  }
  res.writeHead(404);
  res.end('Not found');
});

server.listen(DASHBOARD_PORT, '127.0.0.1', () => {
  console.log(`Forge dashboard on http://127.0.0.1:${DASHBOARD_PORT}`);
});
