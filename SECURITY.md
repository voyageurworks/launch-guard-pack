# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue. Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. It is turned on for the project's repository, `https://github.com/voyageurworks/launch-guard-pack`.

Please do not put real secrets, personal details or the contents of your private list in a report. A description of the steps, or a made-up example that shows the same behaviour, is enough.

## Supported versions

Only the latest 0.x release is supported. Fixes go into a new release; older ones are not patched.

## What counts as a vulnerability

launch-guard's central promise is that it never prints private data: no part of a secret, no value from your private list, no author, email, commit message or branch name, and no path text taken from the private list. It never edits files in your repository, rewrites history or pushes. Its only network use is a read-only `git ls-remote` against your configured remotes (skipped with `--offline`), and the only file it writes is the template from `--init-list` (`--pack` also uses temporary folders). One exception: a `.git` folder made by someone else can point git to a file elsewhere, on Windows also on a network path; see "Scanning a repository you do not trust" in the README. It never starts a program that the scanned repository provides or names; the programs it starts are your own `git`, `npm` (for `--pack`) and `ssh` (for a remote you configured).

Anything that breaks that promise is a security bug, even if it looks small. For example:

- the output shows a secret, or any part of one, or text taken from your private list;
- an error message, stack trace or log line shows a path or file content;
- the tool writes a file other than the `--init-list` template, changes a repository, or contacts a network other than the read-only `git ls-remote` against your configured remotes;
- a scanned repository makes the tool run a program: a file in it, or a setting in its `.git/config`, `.npmrc`, `package.json` or `.corepack.env`;
- a crafted file name or file content makes the report print something it should not.

What `npx` does before the tool starts is outside its control: it reads the `.npmrc` and `node_modules` of the folder you start it in. For a repository you do not trust, start it from another folder and give the path. The GitHub Action does that itself from `@v0.2.7`.

Missed detections (a real secret the scanner did not flag) and false alarms are ordinary bugs; please report those as normal issues using made-up examples.
