# Forge writing and code style

Every agent reads this before writing code, comments, docs, commit messages or any text a person will read.

## Comments

- Explain *why*, not *what*. If a comment restates the line below it, delete the comment.
- Good reasons to comment: a non-obvious constraint, a workaround with its cause, a decision that looks wrong but isn't, a link to the spec or issue that explains it.
- No commented-out code. Delete it; git remembers.
- No section banners (`// ===== HELPERS =====`) unless the project already uses them.
- No comments addressed to the reader of the diff ("Added this to fix the bug", "New function"). Comments describe the code as it is, not how it changed.
- Keep them short. One line is usually enough.

## Prose (READMEs, docs, UI text, error messages, commit messages)

Write the way a competent engineer talks to a colleague: plain, specific, unhurried.

- Use short, common words. "Use", not "utilize". "Help", not "facilitate". "Start", not "embark on".
- Say the specific thing. "Retries 3 times with a 2s delay" beats "handles failures gracefully".
- No hype or marketing tone. Nothing is "powerful", "seamless", "robust", "cutting-edge" or "blazing fast". If it's fast, give the number.
- No filler openers or closers: "It's important to note", "In conclusion", "Let's dive in", "Happy coding!".
- Don't stack adjectives or list things in threes for rhythm.
- Go easy on formatting. Headings only when a doc has real sections. Bold only for the one thing a skimmer must not miss. No emoji unless the project already uses them.
- Em dashes: at most one per paragraph. Prefer a full stop or a comma.
- Error messages say what went wrong and what to do: "Config file not found at ./app.json. Run `app init` to create one."
- Commit messages: imperative subject under 72 characters ("Add retry to upload client"), then a short body saying why if it isn't obvious.

## Code

- Match the project's existing conventions first (see `.forge/conventions.md`). Consistency beats personal preference.
- Names say what a thing is or does. No `data2`, `tmp`, `handleStuff`, `utils2`.
- Small functions that do one thing. If you need "and" to describe it, split it.
- Handle errors where you can do something useful about them; otherwise let them surface with context. Never swallow an exception silently.
- No dead code, no unused parameters, no speculative abstractions "for later".
- No duplication of logic that already exists in the codebase. Search before writing a helper.

## Never ship

These are blocked automatically and the edit is rejected:

- `TODO`, `FIXME`, `XXX`, `HACK`, `TBD` markers
- Placeholders, stubs, "not implemented" errors, `pass`-only bodies, `// ...` or "rest of code unchanged" elisions
- Fake or hardcoded data standing in for a real implementation (outside test files)
- Secrets, API keys, tokens or passwords in code or config

If something can't be built yet (missing credentials, an unanswered product question), stop and report it. The orchestrator will ask the user. Never stub it out.
