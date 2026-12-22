/** What a shell command does, in a few words. */
import assert from "node:assert/strict";
import test from "node:test";
import { say } from "../lib/deed/deed.ts";
import { shellDeeds } from "../lib/deed/shell.ts";

const does = (command: string) => say(shellDeeds(command));

test("a search says what for and where", () => {
	assert.equal(does("rg -n 'kv_pool' engine"), "Search for kv_pool in engine");
	assert.equal(does(`rg -n -A 6 "qwen4_test|batch_test" CMakeLists.txt tests/CMakeLists.txt 2>/dev/null`), "Search for qwen4_test|batch_test in CMakeLists.txt");
	assert.equal(does("rg x a.h b.h c.h"), "Search for x in 3 places");
	assert.equal(does("rg x a.h b.h"), "Search for x in a.h and b.h");
	assert.equal(does("grep -rn --include='*.ts' foldPhase lib/fold | head -20"), "Search for foldPhase in lib/fold");
	assert.equal(does("git grep -n railed"), "Search for railed");
	assert.equal(does("rg -e one -e two src"), "Search for one in src");
	assert.equal(does("rg --files lib"), "List lib");
	assert.equal(does("rg -g '!*.md' -t rust 'fn main' rust/src/main.rs"), "Search for fn main in main.rs");
	assert.equal(does("find lib -name '*.ts' -newer x"), "Find *.ts in lib");
});

test("of a pattern with many parts the first ones show, without what only a regular expression needs", () => {
	assert.equal(does("rg '(draft|pack|Mtp|kMaxRows|template)' a.h"), "Search for draft|pack|Mtp|kMaxRows… in a.h");
	assert.equal(does("rg '\\bfoldPhrase\\(' lib"), "Search for foldPhrase( in lib");
	assert.equal(does("grep 'keepalive\\|keep_alive\\|heartbeat' a.rs"), "Search for keepalive|keep_alive… in a.rs");
	assert.equal(does("rg '|' x"), "Search for | in x");
	assert.equal(does("cat src/{a.h,b.h}; rg x engine/{ffi/n.h,run/s.h}"), "Read a.h, b.h, search for x in n.h and s.h");
	assert.equal(does("cat t_{a,b}/x_{c,d}.cc"), "Read x_c.cc, x_d.cc");
	assert.equal(does("rg '^one|^two$' x"), "Search for one|two in x");
	assert.equal(does("tee a.txt <<'E'\nx\nE"), "Write a.txt");
	assert.equal(does("date -u; df -h; free -g"), "Check disk space, memory", "small steps show when there is nothing else");
	assert.equal(does("wc -c a.js"), "Measure a.js");
});

test("a check of a file's syntax is no run of it", () => {
	assert.equal(does("node --check lib/a.mjs"), "Check a.mjs");
	assert.equal(does("node -c a.js && bash -n run.sh"), "Check a.js, run.sh");
	assert.equal(does("python3 -m py_compile a.py b.py"), "Check a.py, b.py");
	assert.equal(does("bash run.sh"), "Run run.sh");
});

test("reading and listing name the file, by its last part", () => {
	assert.equal(does("sed -n 20,80p /home/me/dev/pi/lib/fold/summary.ts"), "Read summary.ts");
	assert.equal(does("cat a.md b.md c.md"), "Read a.md, b.md, c.md");
	assert.equal(does("cat a b c d e"), "Read a, b, c +2");
	assert.equal(does("head -n 20 /var/log/x.log"), "Read x.log");
	assert.equal(does("tail -c 400 out.log"), "Read out.log");
	assert.equal(does("ls -la build/lib"), "List build/lib");
	assert.equal(does("ls"), "List this folder");
	assert.equal(does("wc -l lib/a.ts"), "Count lines in a.ts");
	assert.equal(does("sed -i 's/a/b/' lib/a.ts"), "Edit a.ts");
	assert.equal(does("cat > notes.md <<'EOF'\nrm -rf everything && x\nEOF"), "Write notes.md");
	assert.equal(does("cat x | tee copy.md"), "Read x, write copy.md");
});

test("git and gh say what they do", () => {
	assert.equal(does("git status --short"), "Check git status");
	assert.equal(does("git -C ~/dev/postbox status -sb"), "Check git status");
	assert.equal(does("git diff --stat"), "Read the git diff");
	assert.equal(does("git log --oneline -5"), "Read the git log");
	assert.equal(does("git show HEAD:engine/model/forward.h | head -n 700"), "Read forward.h at HEAD");
	assert.equal(does("git show 1a2b3c4"), "Read commit 1a2b3c4");
	assert.equal(does("git add a.ts b.ts"), "Stage a.ts, b.ts");
	assert.equal(does("git add -A"), "Stage all changes");
	assert.equal(does(`git commit -q -m "fix: keep the row" -m "more"`), "Commit fix: keep the row");
	assert.equal(does("git commit -F /tmp/msg.txt"), "Commit");
	assert.equal(does("git push origin main"), "Push to origin");
	assert.equal(does("git fetch -q"), "Fetch from git");
	assert.equal(does("git worktree add ../x"), "Run git worktree add");
	assert.equal(does("gh pr checks 212 --watch"), "Run gh pr checks 212");
	assert.equal(does("gh issue view 256 --json title"), "Run gh issue view 256");
});

test("tests, builds and checks", () => {
	assert.equal(does("cargo test -p crucible-server --lib"), "Run the tests of crucible-server");
	assert.equal(does("npm test"), "Run the tests");
	assert.equal(does("npm run test:unit"), "Run the tests");
	assert.equal(does("node --test tests/a.test.ts"), "Run the tests in a.test.ts");
	assert.equal(does("python3 -m pytest tests/test_x.py -q"), "Run the tests in test_x.py");
	assert.equal(does("cargo build --release"), "Build with cargo");
	assert.equal(does("cmake --build build --target nemo -j 8"), "Build nemo");
	assert.equal(does("ninja -C build crucible_plugin"), "Build crucible_plugin");
	assert.equal(does("make -j8"), "Build with make");
	assert.equal(does("npm run build"), "Build with npm");
	assert.equal(does("g++ -std=c++20 -O2 -I. tests/session.cc -o /tmp/session"), "Compile session.cc");
	assert.equal(does("cargo clippy -p x -- -D warnings"), "Check the code with clippy");
	assert.equal(does("npx tsc -p ."), "Check the types");
	assert.equal(does("gitleaks git --staged"), "Look for secrets");
});

test("scripts, waits, copies and the network", () => {
	assert.equal(does("python3 tools/ci/hygiene_scan.py --all"), "Run hygiene_scan.py");
	assert.equal(does("python3 - <<'PY'\nimport os\nprint('git push')\nPY"), "Run a Python script");
	assert.equal(does(`python3 -c "print(1)"`), "Run a Python script");
	assert.equal(does("python3 -m kiln.cli status"), "Run kiln.cli");
	assert.equal(does("node -e 'console.log(1)'"), "Run a Node script");
	assert.equal(does("bash scripts/release.sh"), "Run release.sh");
	assert.equal(does("./deploy.sh all"), "Run deploy.sh");
	assert.equal(does("sleep 30"), "Wait 30 s");
	assert.equal(does("sleep 5m"), "Wait 5 min");
	assert.equal(does("cp a.txt b.txt"), "Copy a.txt");
	assert.equal(does("scp dist.tgz fw01:~/"), "Copy dist.tgz to fw01");
	assert.equal(does("rsync -a build/ fw01:build/"), "Copy build to fw01");
	assert.equal(does("rm -rf /tmp/x"), "Delete /tmp/x");
	assert.equal(does("mkdir -p out/logs"), "Make folder out/logs");
	assert.equal(does("curl -s -H 'Authorization: Bearer abc' https://api.example.com/v1/models?key=s3cret"), "Fetch api.example.com/v1/models");
	assert.equal(does("systemctl --user restart kiln.service"), "Restart kiln.service");
	assert.equal(does("journalctl -u kiln -n 50"), "Read the log of kiln");
});

test("a command it does not know is named by its first plain words", () => {
	assert.equal(does("rex capture -w owner --trim"), "Run rex capture");
	assert.equal(does("owner-daily-check"), "Run owner-daily-check");
	assert.equal(does("/home/me/.cargo/bin/cargo vendor"), "Run cargo vendor");
	assert.equal(does("postbox watch --thread 01a27 --once"), "Run postbox watch");
	assert.equal(does("sqlite3 db.sqlite 'select 1'"), "Run sqlite3 db.sqlite");
	assert.equal(does("tool --token abc123"), "Run tool", "an option's value is never shown");
});

test("wrappers and settings step aside for the command they run", () => {
	assert.equal(does("timeout 30 cargo test"), "Run the tests");
	assert.equal(does("timeout --foreground -k 10 360 build/tests/session"), "Run session");
	assert.equal(does("sudo -n systemctl status nginx"), "Check nginx");
	assert.equal(does("RUST_LOG=debug API_KEY='a b' cargo test"), "Run the tests");
	assert.equal(does("env -u X FOO=1 nice -n 10 make"), "Build with make");
	assert.equal(does("time npm run build"), "Build with npm");
	assert.equal(does("API_KEY=abc"), "Run a command", "a value is never shown");
});

test("a remote command says what it does there", () => {
	assert.equal(does("ssh fw01 'ls -la ~/crucible; df -h; git status'"), "On fw01: list ~/crucible, check git status");
	assert.equal(does(`ssh -o BatchMode=yes me@fw01 "systemctl --user status kiln"`), "Check kiln on fw01");
	assert.equal(does("ssh fw01"), "Connect to fw01");
	assert.equal(does("ssh fw01 'python3 - <<X' <<'EOF'\nx\nEOF"), "Run a Python script on fw01");
});

test("a chain lists its steps, without the ones that only set the scene", () => {
	assert.equal(does("cd /home/me/dev/x && git status --short && git add a.h && git commit -m 'one'"), "Check git status, stage a.h, commit one");
	assert.equal(does(`umask 077; export A=1; set -euo pipefail; echo "--- X ---"; date -u; npm test`), "Run the tests");
	assert.equal(does("cat a.h; cat b.h; cat a.h"), "Read a.h, b.h", "one verb for a run of the same kind, and each thing once");
	assert.equal(does("rg one lib; rg two lib"), "Search for one in lib, two in lib");
	assert.equal(does("ls -la x 2>&1 || true"), "List x");
	assert.equal(does("date -u"), "Check the time", "alone, a small step is what it does");
	assert.equal(does("cd /tmp"), "Go to /tmp");
	assert.equal(does("echo hi"), "Print a line");
	assert.equal(does(""), "");
});

test("loops, groups and quotes do not confuse it", () => {
	assert.equal(does(`for f in a b; do echo "$f"; cat "$f"; done`), "Read $f");
	assert.equal(does("if [ -f x ]; then rm x; fi"), "Delete x");
	assert.equal(does("(cd x && make) && { git status; }"), "Build with make, check git status");
	assert.equal(does("npm test & sleep 5; wait"), "Run the tests, wait 5 s");
	assert.equal(does(`git commit -m "a; b && c"`), "Commit a; b && c");
	assert.equal(does("cat <<EOF > out.txt\n$(git push)\nEOF\ngit status"), "Write out.txt, check git status");
	assert.equal(does("VAR=$(git rev-parse HEAD) && echo $VAR"), "Check a git commit");
});

test("while a command is still written, what is known only grows", () => {
	const whole = `cd /x && rg -n "kv_pool" engine && git status --short && cargo test -p server`;
	let before = "";
	for (let end = 1; end <= whole.length; end++) {
		const now = say(shellDeeds(whole.slice(0, end), { open: end < whole.length }));
		assert.ok(now.startsWith(before), JSON.stringify([whole.slice(0, end), before, now]));
		before = now;
	}
	assert.equal(before, "Search for kv_pool in engine, check git status, run the tests of server");
});

test("the present says what runs", () => {
	assert.equal(say(shellDeeds("rg -n x lib; git status; cargo test"), "now"), "Searching for x in lib, checking git status, running the tests");
	assert.equal(say(shellDeeds("git commit -m y"), "now"), "Committing y");
	assert.equal(say(shellDeeds("rm a"), "now"), "Deleting a");
	assert.equal(say(shellDeeds("git push"), "now"), "Pushing");
});

test("nothing in a command can move the cursor or run long, and any text is safe", () => {
	assert.doesNotMatch(does("rg 'a\x1b[31mb\x07\u202e' lib"), /[\x00-\x1f\u202e]/);
	assert.ok(does(`rg '${"x".repeat(5_000)}' lib`).length < 90);
	const odd = ["'", '"', "\\", "$(", "<<", "<<EOF", "| | |", ";;;", "&&", "rg", "ssh", "ssh -p", "git", "git -C", "git show", "sed -n", "cat", "find", "sleep", "timeout", "timeout 5", "curl", "((", "`", "a=", "git commit -m", "cat >", "for", "python3 -m", "env"];
	for (const text of odd) for (const open of [true, false]) assert.equal(typeof say(shellDeeds(text, { open })), "string", text);
	for (const deep of ["$(", "`$(", "(", "{ ", "\"$(", "ssh a 'ssh b ", "cat {a,b}", "cat x{a,b}", "bash -c \"bash -c "]) for (const open of [true, false]) {
		assert.equal(typeof say(shellDeeds(`git status; ${deep.repeat(20_000)}`, { open })), "string", `${deep} many times`);
	}
	assert.equal(typeof does(`cat ${"{a,b}".repeat(20_000)}`), "string");
	const deeds = shellDeeds(Array.from({ length: 5_000 }, (_, at) => `cat a${at}.txt`).join("; "));
	assert.ok(deeds.length > 10 && deeds.length <= 40, `${deeds.length}: a long command has said enough by then`);
});
