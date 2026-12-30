# Terminal demo: a key that was deleted is still in the history, and launch-guard finds it.
# Recorded by hand with vhs (needs ttyd and ffmpeg) from the repository root after `pnpm build`: vhs docs/demo/demo.tape
Output docs/demo/demo.gif

Set Shell "bash"
Set Width 1100
Set Height 560
Set FontSize 16
Set TypingSpeed 25ms

Hide
Type `alias launch-guard="node $PWD/dist/main.js"; . docs/demo/setup.sh; clear`
Enter
Sleep 2s
Show

Type "git log --oneline"
Enter
Sleep 2s

Type "ls"
Enter
Sleep 2s

Type "launch-guard ."
Sleep 400ms
Enter
Sleep 11s
