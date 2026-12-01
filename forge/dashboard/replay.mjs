#!/usr/bin/env node
// Replays a recorded Forge run into a demo project so the dashboard can be previewed or
// designed against real data without running agents.
//   node replay.mjs <source project folder> [--speed 60] [--at 0.5] [--name "Demo"]
// --speed compresses time (60 = one recorded minute per second).
// --at writes the first fraction of the run instantly, then continues live from there.
import fs from 'node:fs';
import path from 'node:path';
import { FORGE_HOME, forgeDir, readJson, writeJson, registerProject } from '../lib/util.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const source = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!source) {
  console.error('usage: node replay.mjs <source project folder> [--speed 60] [--at 0.5] [--name "Demo"]');
  process.exit(1);
}
const speed = Number(opt('speed', 60));
const at = Math.min(1, Math.max(0, Number(opt('at', 0))));
const events = fs.readFileSync(path.join(forgeDir(source), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const state = readJson(path.join(forgeDir(source), 'state.json'), {});
const name = opt('name', `${state.name || 'run'} (replay)`);

const target = path.join(FORGE_HOME, 'replay', name.replace(/[^\w-]+/g, '-'));
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(forgeDir(target), { recursive: true });
writeJson(path.join(forgeDir(target), 'state.json'), { ...state, name, root: target.replace(/\\/g, '/'), active: true });
registerProject(target, name);
// Copy the run's documents and review files so the dashboard can open them.
for (const f of ['context.md', 'spec.md', 'design.md', 'conventions.md', 'checks.json', 'tasks.json']) {
  const from = path.join(forgeDir(source), f);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(forgeDir(target), f));
}
const reviews = path.join(forgeDir(source), 'reviews');
if (fs.existsSync(reviews)) fs.cpSync(reviews, path.join(forgeDir(target), 'reviews'), { recursive: true });
const out = path.join(forgeDir(target), 'events.jsonl');
fs.writeFileSync(out, '');

// Long idle gaps (an interrupted run, a coffee break) are squeezed to 20 recorded seconds.
const t0 = events[0].ts;
let shift = 0;
const times = events.map((e, i) => {
  if (i > 0) {
    const gap = e.ts - events[i - 1].ts;
    if (gap > 120000) shift += gap - 20000;
  }
  return e.ts - t0 - shift;
});
const total = times[times.length - 1];
const cut = total * at;
const startWall = Date.now() - cut / speed;
const stamp = (i) => Math.round(startWall + times[i] / speed);

let i = 0;
const head = [];
while (i < events.length && times[i] <= cut) {
  head.push(JSON.stringify({ ...events[i], ts: stamp(i) }));
  i++;
}
if (head.length) fs.appendFileSync(out, `${head.join('\n')}\n`);
console.log(`Replaying ${events.length} events into "${name}" at ${speed}x, starting ${Math.round(at * 100)}% in.`);
console.log(`Dashboard: http://127.0.0.1:${process.env.FORGE_PORT || 4477}/?project=${encodeURIComponent(target.replace(/\\/g, '/'))}`);

// Keep state.json's phase in step with the replayed events so the run picker shows it.
const stateFile = path.join(forgeDir(target), 'state.json');
const syncPhase = (lines) => {
  const phases = lines.map((l) => JSON.parse(l)).filter((e) => e.type === 'phase');
  if (phases.length) writeJson(stateFile, { ...readJson(stateFile, {}), phase: phases[phases.length - 1].phase, updatedAt: Date.now() });
};
syncPhase(head);

const tick = setInterval(() => {
  const now = Date.now();
  const batch = [];
  while (i < events.length && stamp(i) <= now) {
    batch.push(JSON.stringify({ ...events[i], ts: stamp(i) }));
    i++;
  }
  if (batch.length) {
    fs.appendFileSync(out, `${batch.join('\n')}\n`);
    syncPhase(batch);
  }
  if (i >= events.length) {
    clearInterval(tick);
    console.log('Replay finished.');
  }
}, 100);
