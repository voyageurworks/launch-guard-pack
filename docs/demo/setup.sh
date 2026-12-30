# Makes the small repository that demo.tape shows: a key was committed and then deleted. The key is random and made here, never stored.
rm -rf /tmp/my-app && mkdir /tmp/my-app && cd /tmp/my-app || exit 1
git init -q -b main
git config user.name "Sam"
git config user.email "sam@users.noreply.github.com"
printf '{ "name": "my-app", "version": "1.0.0", "license": "MIT" }\n' > package.json
printf '# my-app\n' > README.md
printf 'MIT License\n' > LICENSE
printf '# Security\n' > SECURITY.md
mkdir -p .github/workflows
printf 'on: push\n' > .github/workflows/ci.yml
git add -A && git commit -qm "First version"
printf 'export const key = "%s%s";\n' AKIA "$(tr -dc A-Z2-7 < /dev/urandom | head -c 16)" > config.js
git add -A && git commit -qm "Add payments"
git rm -q config.js && git commit -qm "Oops, remove the key"
