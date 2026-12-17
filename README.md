# Tools

CLI tools and automation, written in TypeScript with Effect and run with Vite+.
Each tool has a named TypeScript entry point at the repository root.

## Setup

Install Vite+ (`vp`) and Git, then run `vp install`.
The project pins Node and pnpm in `package.json` and dependencies in `pnpm-lock.yaml`.

## Text to speech

```sh
vp run tts gen "Hello world" --dry-run
vp run tts gen "Hello world"
vp run tts gen "Another take" --voice athena
vp run tts play
vp run tts play 1
vp run tts play --device auto
```

Generation uses Cloudflare Workers AI with Aura 2 English and the `luna` voice
by default. `--model aura-1` selects Aura 1; see `gen --help` for supported voices.
Text must contain non-whitespace and fit within 500 Unicode code points.
Credentials come from the shell's `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`; `.env` files are not loaded.
`--dry-run` previews the request, output path, and estimated cost without loading
credentials, creating files, or sending a request. Cost estimates are bundled
rates, not a live billing quote. Generation sends one paid request with no retries.

Recordings live in this checkout's ignored `tmp/tts/` directory, regardless of
the current working directory:

```text
tmp/tts/20261029-01-hello-world/
  hello-world.mp3
  hello-world.metadata.json
```

Folders use the UTC date, a daily sequence number, and a text excerpt. The metadata
includes the spoken text, model, voice, and request details. `--output` chooses an
MP3 path relative to this checkout or an absolute path; existing files are never
overwritten. Custom outputs outside `tmp/tts/` are played by explicit path.
Each worktree has its own disposable recordings; they are not shared or committed.

Playback requires `mpv` and defaults to the Speakers + BlackHole device
(`coreaudio/~:AMS2_StackedOutput:0`). Use `--device auto` for system output.
With no argument, `play` chooses the newest recording under `tmp/tts/`; a number
selects that daily sequence on the newest date containing it. A file path resolves
relative to this checkout. `mpv --audio-device=help` lists available devices.

## Development

```sh
vp check --fix
vp test
```

Verify changes with formatting, lint, and type checks, then run the relevant CLI
commands directly.

- `vite.config.ts`: formatting, lint, TypeScript checks, and the test scope.

Give future tools named entry points at the repository root, with supporting
modules in `src/<tool>/` as needed. Introduce shared modules when multiple tools
need them.

## Worktrees

`wt` makes and removes git worktrees for tasks in any repository. Run it from
any checkout of the repository.

```sh
wt new fix plan labels        # ~/.t3/worktrees/<repo>/fix-plan-labels, branch fix-plan-labels
wt new pr 123 --exact         # fail instead of adding -2 when the name is taken
wt new hotfix --from origin/production
wt rm                         # the worktree you are in; or wt rm <name|path|branch>
wt rm --force                 # discard unlanded commits; uncommitted changes still refuse
wt init                       # initialize an existing linked worktree or refresh it
wt cleanup                    # stop servers and orphans, keep the checkout and branch
wt list                       # table
wt list --json                # structured output
```

`new` starts from origin's default branch after a fetch, with no upstream, so
the first push names the branch (`git push -u origin HEAD`). If fetching fails,
`new` and `rm` warn on stderr and continue with potentially stale local refs.
Repositories without origin use local refs without a warning.

`new` symlinks every
untracked `.env` and `.env.<suffix>` (`.env.staging`, not the tracked
`.env.example`) the main checkout has, at any depth outside
`node_modules` (`apps/testbed/.env` as well as `.env`), to the same path in the
worktree, when the worktree has that path's folder. A worktree's `.env` is the
main checkout's file, so an edit in either is seen by every checkout.

Run `wt init` when starting in an existing linked worktree, including one made by
another tool. Both `new` and `init` refresh links and run
`vp install --frozen-lockfile` for a root `package.json`. After success,
`node_modules/.wt-install` records a fingerprint of dependency inputs, including
workspace manifests and the lockfile. Repeat runs skip installation when the
fingerprint matches. Run `vp install --frozen-lockfile` directly to repair a
partially damaged installation. No worktree hooks are required.

If setup fails after creation, `new` keeps the worktree. Its `SetupFailedError`
includes `path`, `branch`, `step`, `detail` and a `recovery` command. Fix the cause
and run `wt init <branch>` to resume. Repeating `wt new` may create a second checkout.

A copy of a shared file identical to the main
checkout's, as an older `wt` left `.env`, becomes the link; any other file, or a
link pointing elsewhere, fails rather than being replaced.

`wt cleanup [name|path|branch]` stops Rigging servers and orphan processes in a
linked worktree, even with uncommitted changes. It leaves the checkout and branch
in place. Use it before another tool deletes the checkout. Both `init` and
`cleanup` default to the current worktree and refuse the main checkout.

By default, `rm` requires the worktree tip to be reachable from origin's default
branch. For squash merges it also accepts a PR merged into that branch when
the PR head matches the current worktree tip. It runs the same cleanup for every app
in the worktree, at any depth outside `node_modules` and `.git`: `rigging server
stop <name>` with that folder's own `node_modules/.bin/rigging` for each
`.rigging/servers/<name>/record.json` (or, with no such bin, a stop of the
recorded process group). A failed step stops `rm` before it
removes anything. Then it stops what the worktree left running, removes the
worktree and deletes the branch. After `wt rm` from inside the worktree, `cd`
out: the directory is gone.

`new`, `init`, `cleanup`, `rm` and `list --json` print one JSON document on stdout
(`{ "wt": 1, ... }`) on success (exit 0). Plain `list` prints a table. Progress
and warnings go to stderr. Typed command failures, including those from plain
`list`, exit 1 with `{ "wt": 1, "error": { "_tag", "message", ... } }` on stdout.
Help and version output are text (exit 0). Usage errors show help and exit 2.
Set `$WT_ROOT` to change where worktrees are created.

Put it on PATH with `~/.local/bin/wt`:

```sh
#!/bin/sh
exec vpx ~/Projects/tools/wt.ts "$@"
```

## Shared app tooling

The dev tooling the apps share is not here. `@mw10013/rigging` on npm (source in
[mw10013/rigging](https://github.com/mw10013/rigging)) holds the core and
Cloudflare layers, the house lint rules and `rigging server`. tools lints itself with
rigging's rules: `vite.config.ts` spreads `lint` from
`@mw10013/rigging/core/lint/rules`.
