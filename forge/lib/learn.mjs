// Standing improvements that come out of retros. Global ones live beside the Forge install, not
// inside it, so reinstalling or uninstalling Forge never loses them. Project ones live in the
// project's .forge/ folder and are committed with it.
import fs from 'node:fs';
import path from 'node:path';
import { FORGE_HOME, forgeDir, readJson, writeJson, withLock } from './util.mjs';

export const LEARN_HOME = path.join(path.dirname(FORGE_HOME), 'forge-learnings');
export const BASE_REVIEWER = {
  tests: 'forge-tester',
  code: 'forge-code-reviewer',
  security: 'forge-security-reviewer',
  prose: 'forge-prose-reviewer',
};
export const BASE_REVIEWS = Object.keys(BASE_REVIEWER);
export const SPECIALIST_AGENT = { reviewer: 'forge-specialist-reviewer', tester: 'forge-specialist-tester' };
export const LEARN_KINDS = ['guidance', 'process', 'specialist', 'check'];
export const AUDIENCES = ['all', 'orchestrator', 'architect', 'implementer', 'tester', 'reviewer'];
export const WHEN = ['every', 'sensitive', 'final'];
export const SPECIALIST_NAME = /^[a-z][a-z0-9-]{1,23}$/;

const ROLE_OF = {
  'forge-architect': 'architect',
  'forge-implementer': 'implementer',
  'forge-tester': 'tester',
  'forge-specialist-tester': 'tester',
  'forge-code-reviewer': 'reviewer',
  'forge-security-reviewer': 'reviewer',
  'forge-prose-reviewer': 'reviewer',
  'forge-specialist-reviewer': 'reviewer',
};

// Which guidance audience an agent type belongs to; null for agents that get none.
export function roleOf(agentType) {
  return ROLE_OF[agentType] || null;
}

function storeFile(scope, root) {
  return scope === 'global' ? path.join(LEARN_HOME, 'learnings.json') : path.join(forgeDir(root), 'learnings.json');
}

export function briefDir(scope, root) {
  return scope === 'global' ? path.join(LEARN_HOME, 'specialists') : path.join(forgeDir(root), 'specialists');
}

export function loadLearnings(root) {
  const global = readJson(storeFile('global'), { items: [] }).items.map((i) => ({ ...i, scope: 'global' }));
  const project = root ? readJson(storeFile('project', root), { items: [] }).items.map((i) => ({ ...i, scope: 'project' })) : [];
  return [...global, ...project];
}

export function addLearning(root, scope, item) {
  const file = storeFile(scope, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const data = readJson(file, { items: [] });
    const prefix = scope === 'global' ? 'G' : 'P';
    const next = data.items.reduce((max, i) => Math.max(max, Number(String(i.id).slice(1)) || 0), 0) + 1;
    const entry = { id: `${prefix}${next}`, ...item, createdAt: Date.now() };
    data.items.push(entry);
    writeJson(file, data);
    return { ...entry, scope };
  });
}

export function removeLearning(root, id) {
  const scope = /^G\d+$/.test(id) ? 'global' : /^P\d+$/.test(id) ? 'project' : null;
  if (!scope) return null;
  const file = storeFile(scope, root);
  return withLock(file, () => {
    const data = readJson(file, { items: [] });
    const found = data.items.find((i) => i.id === id);
    if (!found) return null;
    data.items = data.items.filter((i) => i.id !== id);
    writeJson(file, data);
    if (found.kind === 'specialist' && !data.items.some((i) => i.kind === 'specialist' && i.name === found.name)) {
      fs.rmSync(path.join(briefDir(scope, root), `${found.name}.md`), { force: true });
    }
    return { ...found, scope };
  });
}

// Specialists by name. A project specialist replaces a global one with the same name.
export function specialists(root) {
  const byName = new Map();
  for (const s of loadLearnings(root).filter((i) => i.kind === 'specialist')) {
    if (!byName.has(s.name) || s.scope === 'project') byName.set(s.name, { ...s, brief: path.join(briefDir(s.scope, root), `${s.name}.md`) });
  }
  return byName;
}

function applies(spec, task) {
  if (spec.when === 'every') return true;
  if (spec.when === 'sensitive') return !!task.sensitive || task.id === 'FINAL';
  return task.id === 'FINAL';
}

// Every review a task needs before it can be done: the four built-in ones plus any specialist
// whose "when" covers it.
export function reviewKindsFor(root, task) {
  return [...BASE_REVIEWS, ...[...specialists(root).values()].filter((s) => applies(s, task)).map((s) => s.name)];
}

export function reviewerFor(root, kind) {
  if (BASE_REVIEWER[kind]) return BASE_REVIEWER[kind];
  const s = specialists(root).get(kind);
  return s ? SPECIALIST_AGENT[s.role] : null;
}

// Guidance for one audience as a markdown list, or '' when there is none.
export function guidanceFor(root, audience) {
  return loadLearnings(root)
    .filter((i) => i.kind === 'guidance' && (i.for || ['all']).some((f) => f === 'all' || f === audience))
    .map((i) => `- ${i.text} (${i.id}, ${i.scope})`)
    .join('\n');
}

export function processNotes(root) {
  return loadLearnings(root).filter((i) => i.kind === 'process').map((i) => `- ${i.text} (${i.id}, ${i.scope})`).join('\n');
}

export function describeLearning(i) {
  const where = i.scope === 'global' ? 'every project' : 'this project';
  switch (i.kind) {
    case 'guidance': return `${i.id} guidance for ${(i.for || ['all']).join(', ')} (${where}): ${i.text}`;
    case 'process': return `${i.id} process (${where}): ${i.text}`;
    case 'specialist': return `${i.id} specialist "${i.name}" (${i.role}, runs on ${i.when === 'every' ? 'every task' : i.when === 'sensitive' ? 'sensitive tasks and FINAL' : 'FINAL only'}; ${where}): ${i.text || ''}`.trim();
    case 'check': return `${i.id} check "${i.name}" (${where}): ${i.command}`;
    default: return `${i.id} ${i.kind}: ${i.text || ''}`;
  }
}
