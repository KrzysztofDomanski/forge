// Review runs: Forge reviews and fixes changes someone already made on a branch, instead of
// building from a spec. These helpers find what the branch changed and what it was based on.
import { execFileSync } from 'node:child_process';

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function tryGit(root, args) {
  try {
    return git(root, args).trim();
  } catch {
    return null;
  }
}

const isForgeFile = (rel) => rel === '.forge' || rel.startsWith('.forge/');

export function isGitRepo(root) {
  return tryGit(root, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

// The ref the branch is compared against: the one the user named, else the remote's default
// branch, else a local main or master.
export function resolveBase(root, given) {
  const verify = (ref) => tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (typeof given === 'string') return verify(given) ? given : null;
  const remoteHead = tryGit(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  for (const ref of [remoteHead, 'main', 'master', 'origin/main', 'origin/master']) {
    if (ref && verify(ref)) return ref;
  }
  return null;
}

// Paths come back relative to the project folder, which may sit inside a larger repository.
function changedFiles(root, mergeBase) {
  const out = git(root, ['diff', '--name-status', '-z', '-M', '--relative', mergeBase]).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < out.length;) {
    const status = out[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = out[i++];
      const to = out[i++];
      files.push({ path: to, from, status: status[0] });
    } else {
      files.push({ path: out[i++], status: status[0] });
    }
  }
  for (const rel of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
    files.push({ path: rel, status: 'A', untracked: true });
  }
  return files.filter((f) => !isForgeFile(f.path));
}

export function inspectBranch(root, baseRef) {
  const mergeBase = tryGit(root, ['merge-base', baseRef, 'HEAD']);
  if (!mergeBase) return null;
  const branch = tryGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD';
  const head = tryGit(root, ['rev-parse', 'HEAD']);
  const commits = (tryGit(root, ['log', '--format=%h %s', `${mergeBase}..HEAD`]) || '').split('\n').filter(Boolean);
  const files = changedFiles(root, mergeBase);
  const dirty = (tryGit(root, ['status', '--porcelain', '--', '.']) || '').split('\n')
    .filter((l) => l.trim() && !isForgeFile(l.slice(3).replace(/^"|"$/g, '')));
  const stat = tryGit(root, ['diff', '--shortstat', '--relative', mergeBase]) || '';
  return { baseRef, mergeBase, branch, head, commits, files, uncommitted: dirty.length, stat };
}

// How a file read before the branch changed it, for the scan baseline: '' for files the branch
// added, the merge-base version for files it changed, undefined for files it didn't touch.
export function olderTextFor(root, info) {
  const changed = new Map(info.files.map((f) => [f.path, f]));
  return (rel) => {
    const f = changed.get(rel);
    if (!f) return undefined;
    if (f.status === 'A') return '';
    const at = f.from || f.path;
    return tryGit(root, ['show', `${info.mergeBase}:./${at}`]) ?? '';
  };
}

export function describeBranch(info) {
  const counts = info.files.reduce((m, f) => ({ ...m, [f.status]: (m[f.status] || 0) + 1 }), {});
  const parts = [['A', 'added'], ['M', 'changed'], ['D', 'deleted'], ['R', 'renamed']]
    .filter(([k]) => counts[k]).map(([k, w]) => `${counts[k]} ${w}`);
  return [
    `Branch ${info.branch} against ${info.baseRef} (split off at ${info.mergeBase.slice(0, 10)}).`,
    `${info.commits.length} commit${info.commits.length === 1 ? '' : 's'}, ${info.files.length} file${info.files.length === 1 ? '' : 's'} (${parts.join(', ') || 'none'})${info.stat ? `; ${info.stat.trim()}` : ''}.`,
    info.uncommitted ? `${info.uncommitted} uncommitted change${info.uncommitted === 1 ? '' : 's'} in the working tree are part of the review.` : 'The working tree is clean.',
  ].join('\n');
}
