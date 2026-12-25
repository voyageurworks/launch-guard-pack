# Your email address or name is in public commits: how to remove it

Every commit carries the name and email of its author and its committer. A squash merge can add more in `Co-authored-by` lines. Changing your settings later does not touch commits that already exist. This page gives the steps in order. Steps 1 and 3 were run on a throwaway repository (Windows 11, git-filter-repo 2.47.0, 2026-12-25); steps 4 and 5 follow GitHub's documentation.

If what leaked is a **key or password**, replace it at its provider first. That matters more than anything below.

## 1. See what is there

```sh
npx -y @voyageurworks/launch-guard-pack path/to/repo --offline
git log --all --format="%ae%n%ce%n%B"
git for-each-ref refs/tags --format="%(taggername) %(taggeremail)"
```

The first prints only a count, for example `1 address in 2 commits`, so an AI assistant can run it. The other two print the addresses themselves: run them on your own screen. The last one shows who signed each annotated tag, which the count does not include.

## 2. Stop new ones first

- `git config user.name` and `git config user.email` in the repository: use the public name and your GitHub no-reply address.
- In GitHub's email settings, turn on **Keep my email addresses private**. It covers merges and edits made on the website.
- GitHub's **Block command line pushes that expose my email** checks only the most recent commit of a push, and only for private addresses of your own account. It also stops pushes from any private project where you use that address on purpose.

## 3. Rewrite a fresh copy

Keep a backup first. Work on a new clone, never on your working folder.

```sh
git clone --mirror https://github.com/OWNER/REPO.git repo.git
git -C repo.git bundle create ../repo-backup.bundle --all
```

`mailmap.txt`, one line per old address:

```text
Public Name <12345+login@users.noreply.github.com> <old.address@mail.example>
```

`messages.txt`, which removes the co-author lines (a mailmap does not touch message text; add a second line for `Signed-off-by` if you use it):

```text
regex:(?im)^Co-authored-by:.*<old\.address@mail\.example>\s*$==>
```

Then, inside `repo.git`, with [git-filter-repo](https://github.com/newren/git-filter-repo):

```sh
git filter-repo --mailmap ../mailmap.txt --replace-message ../messages.txt
```

Compare before you push: the number of commits, and `git rev-parse BRANCH^{tree}` for each branch, must be the same in the old and the new copy. Only names, addresses and commit ids change.

## 4. Put it online

- Merge or close open pull requests first; GitHub recommends it, because their diffs change.
- Branch protection and tag rules that block force pushes have to be off for the push. Write down the settings and turn them back on straight after.
- git-filter-repo removes the `origin` address, so name it: `git push --force https://github.com/OWNER/REPO.git "refs/heads/*:refs/heads/*" "refs/tags/*:refs/tags/*"`. That leaves out `refs/pull/*`, which GitHub keeps read-only.
- This overwrites whatever is online. If anyone pushed after you made the copy, start again from step 3.
- Every commit id after the first changed one is new. Signatures on rewritten commits are lost, workflows that pin an old commit need the new id, and every other clone has to be fetched again. An old clone can push the old history back.

## 5. What stays, and what you can ask for

According to [GitHub's page on removing sensitive data](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository) (read 2026-12-25), old commits can still be opened in clones and forks, by their commit id, and through pull requests that contain them. GitHub Support can remove pull request references and cached views, but it "won't remove non-sensitive data", and the page does not say whether an author's email counts. Give them the repository, the number of affected pull requests and the first changed commits, and don't repeat the address in the request.

A pull request also shows the account that opened it. Rewriting history does not change that.

## Before the first push it is much easier

None of steps 4 and 5 exist while a repository is private and has never been shared. [Check it before you make it public](check-a-repo-before-making-it-public.md).
