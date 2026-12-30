# Changelog

## 0.2.7 - 2026-12-29

**Before you update: a run that used to pass can now stop with exit code 2.** Exit code 2 means "no report", never "pass". It is new in these cases:

- git refuses to read the repository, for example because another user owns it. This can show up in container jobs; [docs/ci.md](docs/ci.md) has the one line to add. It used to say "not a repository root" and pass.
- None of the history could be read: stored commits are missing or damaged, a branch is broken, git did not answer in time, or it is a partial clone without the old files. It used to say "history incomplete" and pass. A history that was partly read still says "history incomplete" and can pass.
- `--pack` has to copy the project first, and the copy would pass 50,000 files or 256 MB, or a bundled package is a link that leads out of the project or its monorepo. It copies only a package with pack-time scripts such as `prepare`, one in a monorepo with ignore files above it and no `files` list, or one with `#` or `%` in its path.

**If you use the GitHub Action** with its default `version` (`0`), your next run uses 0.2.7 without any change on your side, also when your workflow names an older Action tag. The same goes for `npx` without a version. The numbers 0 and 1 mean what they did.

**Security fix: a scanned repository could run a program on your computer.** This affects 0.2.6 and earlier. If you scan repositories that other people wrote, update.

- **On Windows**, a `git.exe` or `npm.cmd` in the scanned folder ran instead of your own, because Windows looks in the current folder first. The tool now switches that off before it starts anything.
- **On every system**, a `git` in the repository's `node_modules/.bin` ran when you started the tool there with `npx`, which puts that folder first on the PATH. Folders inside the scanned repository, `node_modules/.bin` folders, and empty or relative PATH entries are no longer used to find `git`, `npm` or `ssh`.
- **Settings in the repository's own `.git/config`** could name a program that ran during the scan: a merge driver, a diff program inside a submodule, `core.gitProxy`, or `remote.<name>.uploadpack`. In a partial clone, git also fetched missing files, even with `--offline`. All git calls now share one list of safe settings, never fetch, and never use those programs. With `--pack` on Windows, a `prefix` in the project's `.npmrc` could do the same; that is closed too.
- **`--pack` with npm 10 or older** (npm 10 comes with Node 22): a `.npmrc` with `workspaces=true` made npm run the `prepare` script of a workspace, in spite of `--ignore-scripts`. And where npm is started through corepack, a `packageManager` field or a `.corepack.env` file chose which npm ran. npm now starts in an empty folder and only gets the path of the project, so it reads neither. It also stays offline.
- **The remote check could overwrite a file.** `http.saveCookies` and `http.cookieFile` in `.git/config` made `git ls-remote` write cookies over any file you can write. Other settings there could send a file's cookies or an extra header, or lead the check to another server. The check now runs outside the repository and takes only the remote's address from it.
- **The GitHub Action started npm in the checked-out folder**, so a `.npmrc` or `node_modules` there could replace the scanner itself. It now starts in an empty folder. This fix is in the Action, not in the npm package: use `@v0.2.7`. If you copied the `npx` job from [docs/ci.md](docs/ci.md), copy its last line again.

**A scan that could not read the history no longer passes without a word.**

- Exit code 2 when nothing of it could be read, as described at the top.
- **Secrets in these places in the history are now found:** text in UTF-16 (Windows PowerShell 5.1 writes it), merges of three or more parents, commits hidden by a graft or by `git replace`, and files that only a ref points at. What cannot be read gives "history incomplete", in the text report and in `--json`. The merge check no longer needs git 2.36.
- **`--pack` now scans everything a bundled package brings along.** For a package with a `prepare` or other pack-time script, the packages that a bundled package needs were left out, so a secret in them gave a pass. Text inside such a script in `package.json` was not scanned either.
- A repository's `.git/config` could name an ignore or attribute file elsewhere that kept a file out of the scan. Your own global ones are used now. The README says what [a `.git` folder from someone else](README.md#scanning-a-repository-you-do-not-trust) can still do.
- A remote over `git://` or through a helper program is now "remote not checked". So is one that only works with a proxy, certificate, ssh command or rewritten address set in the repository's own config; the same setting in your global git config still works, unless an `includeIf "gitdir:..."` adds it.

**Also new**

- **New line in the report: `author email in commits`** (info, so it never fails a run). It says how many email addresses, in how many commits, are not no-reply or example addresses, for example `2 addresses in 9 commits`. `Co-authored-by` and `Signed-off-by` lines count too: GitHub adds them to squash merges by itself. Every address on such a line counts; the addresses of people who made a tag do not. It needs no private list, so it also works in CI, and it never prints an address.
- **`--pack` warns when the program itself would not ship:** `program file missing from package` means a file that `bin` or `main` names is not in the package, usually because the build did not run first. A left-over `main` in a package that works without it, such as one with only stylesheets or Markdown files, gives no warning. It is a warning, so a run with `--fail-on warn` can now fail where 0.2.6 passed. Found on one of our own packages, which would have published three files and no program.
- New guide: [your email address or name is in public commits](docs/remove-an-email-from-public-history.md), with the steps that work and what stays reachable on GitHub.
- **`--explain "secret in history"` now answers.** It said "see the note on history below" with nothing below it, in the README too. Five other explanations also pointed at text you could not see there. `--print-hook` now names the line to use if you run the tool with `npx`.
- **`launch-guard --version`** (or `-v`) prints the version. It used to answer "unrecognised or incomplete arguments".
- The Claude Code plugin carries the version of the package again. It had stayed at 0.2.4, so Claude Code could miss an update.
- macOS: a job GitHub never assigned a runner to no longer turns the `macOS` workflow red. The Mac jobs run in `macOS jobs`; `macOS result` still fails on a real macOS failure, and names every job that never got a runner in the job summary and a warning.

## 0.2.6 - 2026-12-08

Closes two ways a secret could pass the scan without a word. The command, flags and exit codes are unchanged.

- **Secrets saved in Jupyter notebooks are now found** (issue 28). In a `.ipynb` file, a key printed into cell output or typed in cell source could hide behind JSON escapes (a line break or quote written with a backslash) and pass the scan. The repository and history scans now decode those strings and report the file and line, never the value. Notebooks up to 10 MiB are read (saved plots often pass the 1 MiB limit, which still applies to other files). Not found: a value on the line after its key word inside one saved string.
- **A history that was only partly read now says so.** A text file that `.gitattributes` marks `-diff` or `binary` shows in git as "Binary files differ", so none of its old lines were read and nothing said it. The report now includes "history incomplete" (information only; the exit code does not change). It also does so when history holds more than 500 binary file versions, too many to check.

## 0.2.5 - 2026-11-16

No change to the scanner or its output: the same command, flags and exit codes as 0.2.4. This release adds the GitHub Action under a version tag and brings the packaged README up to date.

- **A composite GitHub Action** at the repository root (`uses: voyageurworks/launch-guard-pack@v0.2.5`). It replaces only the scan step of the CI job in [docs/ci.md](docs/ci.md): it runs the published `@voyageurworks/launch-guard-pack` with `--offline` (a CI runner has no private list), needs Node 22 or newer, passes its inputs (`path`, `pack`, `fail-on`, `version`) to the shell only through environment variables, and writes the report to the job summary. Checked by a test that reads `action.yml`.
- Docs only: how to install from the GitHub name, whether an AI assistant can run a secret scanner (with a re-read of the gitleaks comparison), what `npm publish` would upload (a worked example), and a README banner.
- macOS: see the release notes for what ran on this commit.

## 0.2.4 - 2026-11-09

First-run polish; the report and `--json` are unchanged, and so are the exit codes except one (a missing git, below).

- **Guided first run.** `launch-guard setup` asks what you want to check (a repository before it goes public, an npm package before you publish, or both) and prints every step with your folder filled in: the offline scan, the optional private list (what it is, that it stays outside every repository and is never printed), `--pack`, `--explain`, a git pre-push hook that needs only Node (it runs through `npx`) and, with `--ci`, a GitHub Actions job. It writes nothing, reads no list and runs no scan itself. Flags: `--check repo|package|both`, `--path`, `--ci`; no flags in a terminal asks; `--prompt` prints a block to paste into an AI assistant that can run commands ([docs/setup-prompt.md](docs/setup-prompt.md)).
- **Next steps after every text report**, on the error stream (so what you paste from the report stays exactly the report): what to do about a failure, why a history finding needs more than deleting a line, that your own words were not checked until you create a private list, and the package check before `npm publish`.
- **A missing git is no longer a pass.** With no `git` on the PATH the history could not be read, yet the scan used to end `RESULT: PASS` with exit code 0 and only "not a repository root", so a pre-push hook or CI job let it through. It now stops with exit code 2 (could not run) and says why; `--pack` does not need git and is unchanged. The one change to exit codes: 2 now also means "git not found" for a repository scan.
- **docs/ci.md** shows a CI job that runs through `npx`, so nothing has to be copied into your repository (the copy-the-skill form is still described).
- Tested from the packed tarball in a throwaway home, several runs: cold start, a folder with spaces, not a repository, no git, missing path, an unknown flag, `--pack` on a throwaway package.

Also in this release (CI and tests only, no change to the program):

- Tests only: `src/freeRunners.test.ts` fails if a workflow uses a runner label that is not on the free list (larger, GPU, self-hosted or unknown runners could be billed), so the CI stays within GitHub's free tier.
- CI/test script only: `scripts/smoke-user.mjs` now quotes Windows arguments correctly when they contain a backslash before a quote (found by CodeQL, `js/incomplete-sanitization`). No change to the package.
- CI only: a `CodeQL` workflow scans the TypeScript/JavaScript code on pushes to `main`, pull requests and weekly (results under Security > Code scanning; not a required check).
- CI only: the `macOS monthly report` workflow also writes its facts (fixed words and numbers) to `status.json` on the `macos-report` branch, so an automatic reviewer can read them without the GitHub API.

## 0.2.3 - 2026-11-04

No change to the tool itself: this release brings the packaged README and CHANGELOG up to date with the repository (macOS testing, release steps) and adds a monthly macOS report.

A new `macOS monthly report` workflow runs on the 1st of each month and posts the facts (macOS jobs passed, failed or without a runner, and any run where macOS was not verified) as a comment on the macOS tracking issue, with a status (QUIET, WATCH, NEEDS ATTENTION) and a recommendation. A recommendation to close the issue needs runs spanning 60 days.

No change to the tool. The required macOS check is now one job, `macOS result`, that runs on an ordinary Linux runner and decides from what the macOS jobs did: a macOS job that ran and failed blocks the merge; if GitHub assigned no Mac, the check passes with a visible warning that macOS was not verified, so a runner shortage no longer forces an administrator override. Every macOS job also runs a real-user smoke test (packs the project, installs the tarball and runs the installed command), so a green macOS means the tool works on a Mac.

No change to the tool. The `macOS` workflow now runs on GitHub's Intel macOS runners (`macos-15-intel`): the Apple-silicon pool (`macos-latest`) often had no free capacity and cancelled every job, while the Intel pool assigns runners. macOS passed on Node 22 and 24 on pull request #7 and on `main` (ebc6153), the first macOS Node 22 result for 0.2.x; this corrects the macOS note under 0.2.0, 0.2.1 and 0.2.2 below, which was true when written. Apple-silicon (arm64) macOS has since been run too: `macos-14`, `macos-15` and `macos-26` each ran the whole suite and passed at least once (382 tests each), so the macOS workflow now covers Intel and Apple silicon on Node 22 and 24, plus the newest macOS as a non-blocking extra. Availability varies by image and by minute (a later run had no runner for `macos-15` while `macos-26` started at once), so a macOS job is sometimes cancelled; macOS stays a non-required check.

## 0.2.2 - 2026-11-03

No change to the tool. The GitHub repository is now `voyageurworks/launch-guard-pack` (GitHub redirects the old address), so the package and the repository share one name; the package links, the CI badge and the release workflow's repository check use the new name. macOS tests moved out of the push CI into a separate workflow that is not a required check and runs on every pull request, weekly and on demand, because GitHub often never assigns a macOS runner and a job that never starts marked every push to main as failed. macOS is therefore still attempted on every change, but it is **not guaranteed to have run**: macOS on Node 22 has still not been run for 0.2.x. The release steps now require a manual macOS run on the release commit with the result, or the gap, written in the release notes. The macOS state is tracked in an open issue.

## 0.2.1 - 2026-11-03

No change to the tool. This is the first version published by GitHub Actions through npm trusted publishing, which also gives it a provenance statement; 0.2.0 was published by hand. The macOS test note under 0.2.0 still applies: macOS on Node 22 has not been run for 0.2.x.

## 0.2.0 - 2026-11-03

**The package is now `@voyageurworks/launch-guard-pack`.** The command is still `launch-guard`, so scripts, hooks and the skill keep working; only the install name changes (`npx -y @voyageurworks/launch-guard-pack <repo>`). The earlier `@voyageurworks/launch-guard` (0.1.0 to 0.1.3) is deprecated in favour of it. The GitHub repository keeps its name.

**Test coverage for this release.** CI passed on ubuntu and Windows with Node 22 and 24, and on macOS with Node 24 (on the code just before the package rename). The macOS Node 22 job never got a runner from GitHub: it was cancelled after 15 minutes with no runner assigned, twice, and the macOS jobs for the final renamed code were still queued when the release was decided. The maintainer accepted releasing without those macOS results. The rename changed only package metadata, documentation and one workflow line, none of it macOS-specific, but macOS Node 22 has not been run for this version.

A new mode, `--pack`, and a few shared improvements. Nothing changes unless you use a new flag, except that the secret scanner now also recognises the credential forms listed below.

- **`--pack`**: scans what `npm pack` would ship instead of the repository. It builds the tarball into a temporary folder with `--ignore-scripts` (nothing is published, no lifecycle script runs), unpacks it with a built-in reader (no links created, no path leaves the folder, size and file-count caps), runs the secret scanner and the private list on every file that would ship (including `dist/` and bundled `node_modules/`), applies package rules, and deletes the temporary folders. The report keeps the same text and JSON shapes and exit codes, and still shows only paths inside the package, fixed labels and numbers, never matched text.
- **No project script ever runs.** npm 10 (bundled with Node 22) still runs `prepare` during `npm pack --ignore-scripts`; found by the Node 22 CI jobs. A project that defines any pack-time script (`prepack`, `prepare`, `postpack`, `prepublish`, `prepublishOnly`, `publish`, `postpublish`) is now packed from a temporary copy with those scripts removed; the project's own files are never changed.
- Package rules: blocks assistant folders (`.claude`, `.codex`, `.cursor`, `.gemini`, `.windsurf`) and `settings.local.json`, session and transcript files, `.env*` files, `.npmrc`, `.git` data and private key files; warns about instruction files, `.pem`/`.key` files without a private key block, source maps that embed source text, a missing `files` list, and install-time scripts.
- New labels, all under the new category `package`; the six fields per finding and `version: 1` of the JSON report are unchanged. `--pack` combines with a path, `--list`, `--json` and `--offline` (accepted, nothing to skip); not with `--init-list` or `--print-hook`. A package that cannot be built or read exits 2 with one fixed message.
- **`--fail-on <block|warn>`**: `warn` makes warnings fail the run as well (exit 1, `RESULT: FAIL`, `"result": "fail"`). The default stays `block`, so nothing changes unless you ask. Works with every scan mode, including `--pack`.
- **`--explain <label>`**: prints what a report label means and what to do about it. The text is generated from the README table and a test keeps the two identical. It is a mode of its own (not combined with other flags) and prints only that fixed text.
- **More secret detectors (repo scan and `--pack` alike)**: `.npmrc` credentials (`_authToken`, `_auth`, `_password` with a literal value; `${NPM_TOKEN}` and placeholders are fine), Docker `config.json` `auth` entries that decode to `user:password`, connection strings with a literal `Password=` next to a `Server=`/`Host=`/`Database=` field (even a short password), and the token formats of PyPI, Docker Hub, Databricks, Linear, Grafana service accounts, Postman and NuGet.
- Internal: `listRepoFiles` can walk `.git`, `node_modules` and `dist` for an unpacked package; the user-profile-path check is available without the git-based repository checks.

## 0.1.3 - 2026-11-02

No change to the scanner. The README now starts with the one command (`npx -y @voyageurworks/launch-guard <repo>`), a real example of its output on a repository with a fake key, a 30-second demo you can run, and an honest comparison with gitleaks and TruffleHog (sourced from their READMEs). The skill install steps moved below it.

## 0.1.2 - 2026-11-02

Version 0.1.1 was tagged but never published to npm (its release job failed before the publish step), so 0.1.2 is the first version published from GitHub Actions.

No change to the scanner. Releases now go through a two-job workflow with an approval step and are published from GitHub Actions with a provenance statement (npm trusted publishing); more search keywords in `package.json`.

## 0.1.0 - 2026-11-01

First version. Published to npm as `@voyageurworks/launch-guard` (published by hand, so this first version has no provenance badge); it can also be used by copying the `skill/` folder.

- Scans a private git repository before it goes public and reports where problems are, never what they are: file and line, the kind of problem, and which entry of your private list matched. It does not print a secret, any part of one, a value from your list, an author, a commit message or a branch name.
- Four checks: secrets in files (known key formats and private key blocks), personal details and restricted terms from your own private list (in file contents, file names, and the whole git history including commit messages, authors and reflog), old commits that may still be reachable after a history rewrite, and repository basics (licence, security policy, CI, and similar).
- Works as a Claude Code / Codex skill (the `skill/` folder with one dependency-free script) or from the command line: `node skill/launch-guard.mjs <repo>`.
- `--offline` skips the only network step, a read-only `git ls-remote` against your configured remotes. `--init-list` writes a template for the private list; nothing else is ever written.
- Exit codes: 0 for no blocking findings, 1 when anything blocks publishing, 2 when the tool itself could not run.
- Every git call is bounded by a timeout. A git that does not answer ends in a visible "history incomplete" or "not a repository root" note, not a silent pass and not a hang.
- The history check also reads what a merge commit changed beyond an automatic merge (git 2.36+), and the messages and taggers of annotated tags.
- The secret rule follows a value that sits on a later line than its key (a YAML block, a continuation, a string split with `+`, up to four lines), reads quoted values with symbols, knows more provider token formats and `Authorization: Bearer` headers. A repository with submodules or an untracked nested repository gets an info note that they were not scanned.
- The remote check uses your own ssh setting (`GIT_SSH_COMMAND`, global or system `core.sshCommand`, `GIT_SSH`) instead of replacing it, adding batch mode (first, so it cannot be undone) to a plain `ssh`. The scanned repository's own `core.sshCommand` and `core.fsmonitor` are never run, so scanning someone else's clone cannot execute their program.
- The history scan pins the diff options it depends on, so a user's `log.showRoot`, `diff.suppressBlankEmpty` or `diff.context` cannot hide or misplace a finding.
- Every keyword and format pattern is linear-time on hostile input (a 1 MB single line takes under a second); two older patterns that were quadratic were fixed.
- `--json` prints the report as one JSON document with the same six fixed fields per finding (and the same exit code), for scripts and CI. `--print-hook` prints a git pre-push hook to the screen; the tool still writes nothing inside a repository. `docs/ci.md` has a ready GitHub Actions job.
- Unreachable objects are reported as one line with a count.
- A leak test suite checks that the secrets, list values, names and paths planted in test repositories never appear in any output or error.
