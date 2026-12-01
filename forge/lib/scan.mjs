// Static scanners for placeholder code, AI-sounding prose and committed secrets.
// They run after every edit (hooks) and over the whole project (`forge check`).
import fs from 'node:fs';
import path from 'node:path';
import { readJson, forgeDir, normalizePath, walkFiles, FORGE_HOME } from './util.mjs';

const CODE_EXT = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'pyi', 'cs', 'java', 'kt', 'kts', 'go', 'rs', 'rb',
  'php', 'c', 'cc', 'cpp', 'cxx', 'h', 'hpp', 'swift', 'm', 'lua', 'sh', 'bash', 'ps1', 'psm1',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'vue', 'svelte', 'astro', 'sql', 'yaml', 'yml',
  'toml', 'gd', 'shader', 'hlsl', 'glsl', 'dart', 'scala', 'ex', 'exs', 'erl', 'clj', 'r',
]);
const DOC_EXT = new Set(['md', 'mdx', 'txt', 'rst', 'adoc']);
const HASH_COMMENT = new Set(['py', 'pyi', 'rb', 'sh', 'bash', 'ps1', 'psm1', 'yaml', 'yml', 'toml', 'r', 'ex', 'exs', 'gd']);
const DASH_COMMENT = new Set(['sql', 'lua']);
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock)$|\.min\.(js|css)$|\.map$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?|fixtures?|__mocks__|mocks?|testdata)\/|\.(test|spec|stories)\.[a-z]+$|_test\.[a-z]+$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$|Tests?\.cs$/i;

export function classify(file) {
  const norm = normalizePath(file);
  if (SKIP_FILE.test(norm) || /(^|\/)\.forge\//.test(norm)) return null;
  const ext = path.extname(norm).slice(1).toLowerCase();
  if (CODE_EXT.has(ext)) return { kind: 'code', ext, test: TEST_FILE.test(norm) };
  if (DOC_EXT.has(ext)) return { kind: 'doc', ext, test: TEST_FILE.test(norm) };
  if (/(^|\/)(\.env\.example|\.env\.sample|\.env\.template|Dockerfile|Makefile)$/i.test(norm)) {
    return { kind: 'code', ext: 'sh', test: false };
  }
  return null;
}

// Splits each line into the part that is a comment (or prose, for docs) and the code part.
export function splitLines(text, info) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inBlock = false;
  let inDocstring = false;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (info.kind === 'doc') {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        out.push({ n: i + 1, line, comment: '', code: line });
        continue;
      }
      out.push({ n: i + 1, line, comment: inFence ? '' : line, code: inFence ? line : '' });
      continue;
    }
    let comment = '';
    let code = line;
    if (info.ext === 'py' || info.ext === 'pyi') {
      const quotes = (line.match(/"""|'''/g) || []).length;
      if (inDocstring || quotes > 0) {
        comment = line;
        code = '';
        if (quotes % 2 === 1) inDocstring = !inDocstring;
        out.push({ n: i + 1, line, comment, code });
        continue;
      }
    }
    if (inBlock) {
      const end = line.indexOf('*/');
      const endHtml = line.indexOf('-->');
      if (end >= 0 || endHtml >= 0) inBlock = false;
      out.push({ n: i + 1, line, comment: line, code: '' });
      continue;
    }
    const slash = findLineComment(line, '//');
    const blockStart = line.indexOf('/*');
    const htmlStart = line.indexOf('<!--');
    if (HASH_COMMENT.has(info.ext)) {
      const hash = findLineComment(line, '#');
      if (hash >= 0 && !/^\s*#!/.test(line)) {
        comment = line.slice(hash);
        code = line.slice(0, hash);
      }
    } else if (DASH_COMMENT.has(info.ext)) {
      const dash = findLineComment(line, '--');
      if (dash >= 0) {
        comment = line.slice(dash);
        code = line.slice(0, dash);
      }
    } else if (slash >= 0) {
      comment = line.slice(slash);
      code = line.slice(0, slash);
    }
    if (blockStart >= 0 && (slash < 0 || blockStart < slash)) {
      comment = line.slice(blockStart);
      code = line.slice(0, blockStart);
      if (!line.includes('*/', blockStart + 2)) inBlock = true;
    } else if (htmlStart >= 0) {
      comment = line.slice(htmlStart);
      code = line.slice(0, htmlStart);
      if (!line.includes('-->', htmlStart + 4)) inBlock = true;
    } else if (/^\s*\*/.test(line) && !comment) {
      comment = line;
      code = '';
    }
    out.push({ n: i + 1, line, comment, code });
  }
  return out;
}

// Finds a comment token that is not inside a string literal or a URL.
function findLineComment(line, token) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (line.startsWith(token, i)) {
      if (token === '//' && line[i - 1] === ':') continue;
      if (token === '#' && /[\w$&]/.test(line[i - 1] || '')) continue;
      return i;
    }
  }
  return -1;
}

const MARKER = /\b(TODO|FIXME|XXX|HACK|TBD)\b/;
const COMMENT_PHRASES = [
  /\bplaceholder\b/i,
  /\bstub(bed|s)?\b/i,
  /\bnot (yet )?implemented\b/i,
  /\bunimplemented\b/i,
  /\bto be implemented\b/i,
  /\bimplement (this|me|later|properly)\b/i,
  /\bcoming soon\b/i,
  /\bfor now\b/i,
  /\btemporary (fix|hack|solution|implementation|workaround)\b/i,
  /\bin a real (app|application|implementation|project|world|system)\b/i,
  /\bin production,? you (would|should)\b/i,
  /\bsimplified (version|implementation|logic)\b/i,
  /\b(dummy|fake|mock(ed)?) (data|implementation|response|value|logic)\b/i,
  /\b(rest|remainder) of (the )?(code|implementation|file|logic)\b/i,
  /\b(existing|other|previous) code (here|remains|unchanged|goes)\b/i,
  /\b(your|add|insert) (code|logic|implementation)( goes)? here\b/i,
  /\b(remains|stays) (the same|unchanged)\b/i,
];
// Indexes into COMMENT_PHRASES: stubs and mocks are normal in tests; UI "placeholder" and
// "remains the same" are normal in docs.
const TEST_OK_PHRASES = new Set([1, 12]);
const DOC_OK_PHRASES = new Set([0, 16]);

function codePlaceholders(rows, info) {
  const hits = [];
  for (let i = 0; i < rows.length; i++) {
    const { n, code, line } = rows[i];
    if (/throw\s+new\s+Error\(\s*['"`](not implemented|todo|unimplemented|implement)/i.test(code)) {
      hits.push({ n, rule: 'not-implemented', text: line });
    }
    if (/\bNotImplementedException\b/.test(code)) hits.push({ n, rule: 'not-implemented', text: line });
    if (/\b(unimplemented|todo)!\s*\(/.test(code)) hits.push({ n, rule: 'not-implemented', text: line });
    if (/panic\(\s*"(not implemented|todo)/i.test(code)) hits.push({ n, rule: 'not-implemented', text: line });
    if (/^\s*(\/\/|#|\/\*)\s*\.{3}\s*(\*\/)?\s*$/.test(line)) hits.push({ n, rule: 'elided-code', text: line });
    if (/lorem ipsum/i.test(line) && !info.test) hits.push({ n, rule: 'lorem-ipsum', text: line });
    if (info.ext === 'py') {
      const prev = previousCode(rows, i);
      const prevPrev = prev ? previousCode(rows, rows.indexOf(prev)) : null;
      const abstract = [prev, prevPrev].some((r) => r && /@(abc\.)?abstractmethod|@overload|Protocol\)/.test(r.line));
      if (/raise\s+NotImplementedError/.test(code) && !abstract && !nearAbstract(rows, i)) {
        hits.push({ n, rule: 'not-implemented', text: line });
      }
      if (/^\s*(pass|\.\.\.)\s*$/.test(code) && prev) {
        if (/^\s*(async\s+)?def\s/.test(prev.line) && !nearAbstract(rows, i) && info.ext !== 'pyi') {
          hits.push({ n, rule: 'empty-function', text: line });
        }
        if (/^\s*except\b.*:\s*$/.test(prev.line)) hits.push({ n, rule: 'swallowed-exception', text: line });
      }
    }
    if (/\bcatch\s*(\([^)]*\))?\s*\{\s*\}/.test(code)) hits.push({ n, rule: 'swallowed-exception', text: line });
  }
  return hits;
}

function previousCode(rows, i) {
  for (let j = i - 1; j >= 0; j--) if (rows[j].line.trim()) return rows[j];
  return null;
}

function nearAbstract(rows, i) {
  for (let j = Math.max(0, i - 4); j < i; j++) {
    if (/@(abc\.)?abstractmethod|@overload|\(Protocol\)|\(ABC\)/.test(rows[j].line)) return true;
  }
  return false;
}

export function scanPlaceholders(text, info) {
  const rows = splitLines(text, info);
  const hits = [];
  for (const { n, comment, line } of rows) {
    if (!comment) continue;
    if (MARKER.test(comment)) hits.push({ n, rule: 'todo-marker', text: line });
    COMMENT_PHRASES.forEach((re, idx) => {
      if (info.test && TEST_OK_PHRASES.has(idx)) return;
      if (info.kind === 'doc' && DOC_OK_PHRASES.has(idx)) return;
      if (re.test(comment)) hits.push({ n, rule: 'placeholder-comment', text: line });
    });
  }
  if (info.kind === 'code') hits.push(...codePlaceholders(rows, info));
  return dedupe(hits);
}

function dedupe(hits) {
  const seen = new Set();
  return hits.filter((h) => {
    const k = `${h.n}:${h.rule}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function loadProseRules(root) {
  const rules = readJson(path.join(FORGE_HOME, 'style', 'rules.json'), { block: [], warn: [] });
  const allowFile = root ? path.join(forgeDir(root), 'prose-allow.txt') : null;
  const allow = allowFile && fs.existsSync(allowFile)
    ? fs.readFileSync(allowFile, 'utf8').split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const compile = (list) => list
    .filter((r) => !allow.includes(r.word.toLowerCase()))
    .map((r) => ({ ...r, re: new RegExp(r.pattern, 'i') }));
  return { block: compile(rules.block), warn: compile(rules.warn) };
}

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

export function scanProse(text, info, rules) {
  const rows = splitLines(text, info);
  const block = [];
  const warn = [];
  for (const { n, comment, line } of rows) {
    if (!comment) continue;
    for (const r of rules.block) {
      if (r.re.test(comment)) block.push({ n, rule: r.word, hint: r.hint, text: line });
    }
    for (const r of rules.warn) {
      if (r.re.test(comment)) warn.push({ n, rule: r.word, hint: r.hint, text: line });
    }
    if ((comment.match(/—/g) || []).length > 1) warn.push({ n, rule: 'em-dashes', hint: 'Use at most one em dash; prefer a full stop or comma.', text: line });
    if (EMOJI.test(comment) && info.kind === 'code') warn.push({ n, rule: 'emoji', hint: 'No emoji in code comments.', text: line });
  }
  return { block, warn };
}

const SECRET_PATTERNS = [
  { rule: 'aws-access-key', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'private-key', re: /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { rule: 'github-token', re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { rule: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { rule: 'openai-key', re: /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/ },
  { rule: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { rule: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { rule: 'stripe-live-key', re: /\b(sk|rk)_live_[A-Za-z0-9]{20,}/ },
];
const GENERIC_SECRET = /\b(api[_-]?key|secret|token|passw(or)?d|client[_-]?secret|access[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{12,})["']/i;
const SAFE_VALUE = /^(your|example|changeme|change-me|replace|xxx|test|dummy|fake|placeholder|<|\$\{|\{\{|process\.env|os\.environ)/i;

export function scanSecrets(text, info) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const p of SECRET_PATTERNS) {
      if (p.re.test(line)) hits.push({ n: i + 1, rule: p.rule, text: redact(line) });
    }
    if (!info.test) {
      const m = line.match(GENERIC_SECRET);
      if (m && !SAFE_VALUE.test(m[3]) && /[0-9]/.test(m[3]) && /[A-Za-z]/.test(m[3])) {
        hits.push({ n: i + 1, rule: 'hardcoded-credential', text: redact(line) });
      }
    }
  });
  return hits;
}

function redact(line) {
  return line.replace(/(["'=:]\s*["']?)([A-Za-z0-9_\-/+=.]{8})[A-Za-z0-9_\-/+=.]{4,}/g, '$1$2…[redacted]').slice(0, 200);
}

export function scanFile(file, root) {
  const info = classify(file);
  if (!info) return null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return scanText(file, text, root);
}

// Scans text as if it were the contents of `file`. Review runs use it on older versions of a file.
export function scanText(file, text, root) {
  const info = classify(file);
  if (!info || text.includes('\u0000')) return null;
  const rules = loadProseRules(root);
  return {
    file,
    info,
    placeholders: scanPlaceholders(text, info),
    prose: scanProse(text, info, rules),
    secrets: scanSecrets(text, info),
  };
}

export function baselineFile(root) {
  return path.join(forgeDir(root), 'baseline.json');
}

export function relKey(root, file) {
  return normalizePath(path.relative(root, path.resolve(root, file)));
}

// Records pre-existing findings in an existing project so Forge only blocks new ones.
// `olderText(rel)` lets a review run count a file as it was before the branch changed it:
// it returns that version's text, '' for a file the branch added, or undefined to use the file as it is now.
export function writeBaseline(root, olderText = () => undefined) {
  const baseline = {};
  for (const file of walkFiles(root)) {
    const before = olderText(relKey(root, file));
    const r = before === undefined ? scanFile(file, root) : scanText(file, before, root);
    if (!r) continue;
    const counts = {
      placeholders: r.placeholders.length,
      prose: r.prose.block.length,
      secrets: r.secrets.length,
    };
    if (counts.placeholders || counts.prose || counts.secrets) baseline[relKey(root, file)] = counts;
  }
  fs.writeFileSync(baselineFile(root), JSON.stringify(baseline, null, 2));
  return baseline;
}

// Returns only the findings that exceed the file's recorded baseline.
export function newFindings(root, result) {
  const baseline = readJson(baselineFile(root), {});
  const base = baseline[relKey(root, result.file)] || { placeholders: 0, prose: 0, secrets: 0 };
  const over = (list, n) => (list.length > n ? list : []);
  return {
    placeholders: over(result.placeholders, base.placeholders),
    prose: over(result.prose.block, base.prose),
    secrets: over(result.secrets, base.secrets),
    warn: result.prose.warn,
    baselined: base.placeholders + base.prose + base.secrets > 0,
  };
}
