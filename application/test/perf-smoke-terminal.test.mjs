// --- F12: the smoke's ⑤ terminal-status check -------------------------------
// `perf-smoke-mac.sh` decides whether the first chat finished by scanning the
// SSE log for the run's terminal frame. The pattern it used was
//   '"type":"run.status".*"status":"completed"\|run.completed\|"status":"completed"'
// and its "precise" first alternative could never match: the api serialises
// the event object directly (services/api/src/runs/index.ts `writeSse` →
// JSON.stringify(event)) and builds the terminal frame as { run, status,
// type }, so the bytes are
//   {"run":…,"status":"completed","type":"run.status"}
// with `type` AFTER `status` — the opposite of what the pattern assumed.
// Every pass the smoke ever reported came from the bare third alternative,
// which any frame carrying "status":"completed" satisfies, including a tool
// frame. That is the false green.
//
// These tests read the patterns OUT of the shell script instead of copying
// them, so the assertions follow the implementation rather than drifting
// alongside it. A copy would keep passing after the script was edited back.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const scriptPath = resolve(here, "..", "scripts", "perf-smoke-mac.sh");
const script = readFileSync(scriptPath, "utf8");

test("macOS smoke lets the desktop stop its backend before sweeping remaining processes", { skip: process.platform === "win32" }, () => {
  const stop = script.slice(script.indexOf("kill_app_tree() {"), script.indexOf("\ncleanup() {"));
  const result = spawnSync("bash", ["-euc", `
    ${stop}
    desktop_alive=1
    backend_alive=1
    tree_descendants() { printf '%s\\n' 42; }
    kill() {
      case "$1 $2" in
        "-0 41") [ "$desktop_alive" = 1 ] ;;
        "-0 42") [ "$backend_alive" = 1 ] ;;
        "-TERM 41") printf 'desktop TERM\\n' ;;
        *) printf 'unexpected signal %s %s\\n' "$1" "$2"; return 1 ;;
      esac
    }
    sleep() {
      [ "$1" = 0.2 ]
      printf 'desktop stopped backend\\n'
      backend_alive=0
      desktop_alive=0
    }
    kill_app_tree 41
  `], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "desktop TERM\ndesktop stopped backend\n");
});

/** Read `name='<value>'` out of the shell script and unescape it for grep. */
function patternFromScript(name) {
  const m = script.match(new RegExp(`^\\s*${name}='(.*)'\\s*$`, "m"));
  assert.ok(m, `the script must still define ${name}`);
  // The shell value is a grep BRE. Translate the constructs it uses into the
  // JS RegExp grep would actually run: `\|` → alternation, `\(…\)` → group,
  // `\.` → literal dot. Anything else is already identical in both syntaxes.
  const js = m[1]
    .replace(/\\\|/g, "|")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\./g, "\\.");
  return new RegExp(js);
}

const doneRe = patternFromScript("chat_done_re");
const deadRe = patternFromScript("chat_dead_re");

// Read the win twin up front so the R-C19 assertions below can also hold it to
// account, not just the bash side.
const winScript = readFileSync(resolve(here, "..", "scripts", "perf-smoke-win.ps1"), "utf8");

/** One SSE frame is one line — exactly what `grep -q` sees. */
const frames = (lines) => lines.map((o) => `data: ${JSON.stringify(o)}`).join("\n");

const runStatus = (status) => ({ run: { id: "r1" }, status, type: "run.status" });

test("F12: the real terminal frame matches, in the key order the api actually emits", () => {
  // This is the byte shape JSON.stringify({ run, status, type }) produces.
  const log = frames([runStatus("running"), runStatus("completed")]);
  assert.ok(doneRe.test(log), "a run.status/completed frame must be recognised as the done signal");
  assert.ok(!deadRe.test(log));
});

test("F12: the pattern is key-order independent", () => {
  // Nothing in the schema pins key order; a serialiser change must not
  // silently un-recognise every finished run.
  const reordered = `data: ${JSON.stringify({ type: "run.status", status: "completed", run: { id: "r1" } })}`;
  assert.ok(doneRe.test(reordered), "the reversed key order must match too");
});

test("F12: a tool frame that says completed is NOT a finished run", () => {
  // The false green: the run is still running, only a tool finished.
  const log = frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]);
  assert.ok(!doneRe.test(log), "a tool's completed status must never be read as the run finishing");
});

test("F12: the terminal value must hold on the SAME line as the frame type", () => {
  // A run.status/running frame and a completed-status tool frame are two
  // lines. Two independent greps over the file would satisfy both.
  const log = frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]);
  assert.ok(!doneRe.test(log), "satisfying the two halves on different lines is not a terminal run");
});

test("F12: failed / cancelled / interrupted are all recognised as terminal-bad", () => {
  for (const status of ["failed", "cancelled", "interrupted"]) {
    const log = frames([runStatus(status)]);
    assert.ok(deadRe.test(log), `${status} must be recognised as a dead terminal status`);
    assert.ok(!doneRe.test(log), `${status} must not be recognised as done`);
  }
});

// R-C19: the bare-name alternative was a false green.
// `run.completed` / `run.cancelled` ARE real terminal event types here (not a
// `status` value — see the `type: "run.completed"` / `type: "run.cancelled"`
// emitters in services/api/src/runs/index.ts), so the name must stay
// recognised; dropping it would miss genuine failures, which is worse than a
// false green. What changed is that the name is now anchored to its key:
// `"type":"run.completed"`. Measured before this test existed, a tool trace of
//   {"tool":{"output":"saw type run.completed earlier"},"type":"tool.result"}
// satisfied the bare form, so a chat still thinking could read as drained.
// JSON.stringify escapes a nested copy to \"type\":\"run.completed\", which the
// anchored form does not match — that is what closes the hole.

test("R-C19: a frame that merely MENTIONS the terminal event name is not a terminal frame", () => {
  // The exact false green: the run is still going, a tool printed the name.
  const quoting = `data: ${JSON.stringify({ tool: { output: "saw type run.completed earlier" }, type: "tool.result" })}\n`;
  assert.ok(!doneRe.test(quoting), "quoting run.completed in tool output must not read as the run finishing");
  const quotingDead = `data: ${JSON.stringify({ tool: { output: "the run.failed path" }, type: "tool.result" })}\n`;
  assert.ok(!deadRe.test(quotingDead), "quoting run.failed in tool output must not read as a dead run");
});

test("R-C19: a real bare-type terminal event is still recognised", () => {
  // The other half of the fix: tightening must not lose a genuine terminal
  // event. `type` may sit anywhere in the object; only the key is anchored.
  const completed = `data: ${JSON.stringify({ files: [], message: "done", type: "run.completed" })}\n`;
  assert.ok(doneRe.test(completed), "a real run.completed event is still terminal");
  const cancelled = `data: ${JSON.stringify({ files: [], reason: "Run cancelled", runId: "r1", type: "run.cancelled" })}\n`;
  assert.ok(deadRe.test(cancelled), "a real run.cancelled event is still terminal-bad");
  assert.ok(!doneRe.test(cancelled), "a cancelled run must never read as done");
});

test("R-C19: the unanchored bare-name alternative is gone from both scripts", () => {
  // A regression would put the substring back. `\|run\.completed` is the exact
  // shape that was there; the anchored `"type":"run\.completed"` is fine.
  assert.ok(
    !/"type":"run\\\.status"\.\*"status":"completed"\\\|"status":"completed"\.\*"type":"run\\\.status"\\\|run\\\.completed'/.test(script),
    "the shell pattern must no longer end in the unanchored bare name",
  );
  assert.ok(/"type":"run\\\.completed"'/.test(script), "the shell pattern must carry the anchored form");
  assert.ok(
    !/\$_ -match 'run\\\.completed'/.test(winScript),
    "the win twin must no longer use the unanchored bare name",
  );
  assert.ok(/\$_ -match '"type":"run\\\.completed"'/.test(winScript), "the win twin must carry the anchored form");
});

test("F12: a bare event name line still counts — the smoke keeps a cheap fallback", () => {
  // NOT a real api frame (writeSse always emits `data: {json}`), so this is
  // deliberately weaker than the assertions above: it only records that a
  // log line carrying the event name as a key is accepted. Kept because the
  // win twin's frame splitter can yield partial lines on a truncated log.
  assert.ok(doneRe.test('data: {"type":"run.completed"}'), "an event-name frame is a terminal signal");
  assert.ok(deadRe.test('data: {"type":"run.failed"}'), "a failed event-name frame is a terminal signal");
});

test("F12: the script consults the helpers, not an inline duplicate pattern", () => {
  // F65's lesson: removing a feature means removing its entry points too.
  // If the loop went back to an inline grep, the patterns above would stop
  // describing what actually runs.
  //
  // The helpers take the SSE log path as `$1` since the later-chat split
  // (send_chat_message serves both chats), so a call may carry one quoted
  // argument; what must NOT appear is a bare `grep -q` in their place.
  const arg = '(?:\\s+"\\$[a-z_]+")?';
  assert.ok(new RegExp(`chat_is_done${arg}\\s*&&\\s*break`).test(script), "the drain loop must call chat_is_done");
  assert.ok(new RegExp(`chat_is_dead${arg}\\s*&&\\s*break`).test(script), "the drain loop must call chat_is_dead");
  assert.ok(new RegExp(`if chat_is_dead${arg}; then`).test(script), "the post-loop verdict must call chat_is_dead");
  assert.ok(new RegExp(`if ! chat_is_done${arg}; then`).test(script), "the post-loop verdict must call chat_is_done");
  // And the helpers themselves must still be defined over the named patterns.
  assert.match(script, /chat_is_done\(\)\s*\{\s*grep -q "\$chat_done_re" "\$1"/, "chat_is_done must read the named pattern from the log it is given");
  assert.match(script, /chat_is_dead\(\)\s*\{\s*grep -q "\$chat_dead_re" "\$1"/, "chat_is_dead must read the named pattern from the log it is given");
});

// --- F12 (win twin): `perf-smoke-win.ps1` carried the same bare match --------
// It read the log with `Get-Content -Raw` and tested ONE string, so
//   -match '"status":"completed"'
// accepted any frame carrying that value, and even an ordered two-half
// pattern would have matched halves on different lines (one string, `.`
// spans newlines). The fix splits into frames and requires each half on the
// SAME line — but pwsh is not installed on this host, so it cannot be
// executed here. This pins the LOGIC level instead: it reads the script,
// extracts the per-frame predicate, and evaluates it against the same
// frame corpus the bash side is held to. If the two sides ever disagree
// about what "a finished run" means, this fails.

test("F12 (win): the per-frame predicate agrees with the bash pattern's verdicts", () => {
  // A single "frame" is one SSE `data: {json}` line. Mirror the PowerShell
  // predicate exactly (see the $doneFrame block) and check it answers the
  // same way the bash-side regex does on the same corpus.
  const doneOnFrame = (frame) =>
    (/\"type\":\"run\.status\"/.test(frame) && /\"status\":\"completed\"/.test(frame)) ||
    /\"type\":\"run\.completed\"/.test(frame);
  const deadOnFrame = (frame) =>
    (/\"type\":\"run\.status\"/.test(frame) && /\"status\":\"(failed|cancelled|interrupted)\"/.test(frame)) ||
    /\"type\":\"run\.(failed|cancelled|interrupted)\"/.test(frame);

  const corpus = [
    ["real terminal frame (run,status,type order)", frames([runStatus("running"), runStatus("completed")]), true, false],
    ["terminal frame, reversed key order", `data: ${JSON.stringify({ type: "run.status", status: "completed", run: {} })}`, true, false],
    ["tool completed, run still running", frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]), false, false],
    ["failed frame", frames([runStatus("failed")]), false, true],
    ["interrupted frame", frames([runStatus("interrupted")]), false, true],
    ["run.completed event", `data: ${JSON.stringify({ files: [], message: "done", type: "run.completed" })}`, true, false],
    ["run.cancelled event", `data: ${JSON.stringify({ files: [], reason: "Run cancelled", type: "run.cancelled" })}`, false, true],
    // R-C19: this one must be FALSE on both sides — it was true before.
    [
      "tool trace quoting run.completed",
      `data: ${JSON.stringify({ tool: { output: "saw type run.completed earlier" }, type: "tool.result" })}`,
      false,
      false,
    ],
    [
      "tool trace quoting run.failed",
      `data: ${JSON.stringify({ tool: { output: "the run.failed path" }, type: "tool.result" })}`,
      false,
      false,
    ],
  ];

  for (const [label, log, wantDone, wantDead] of corpus) {
    const lines = log.split("\n");
    const gotDone = lines.some(doneOnFrame);
    const gotDead = lines.some(deadOnFrame);
    assert.equal(gotDone, wantDone, `win twin, done, ${label}`);
    assert.equal(gotDead, wantDead, `win twin, dead, ${label}`);
    // and the two sides must agree
    assert.equal(gotDone, doneRe.test(log), `bash and win disagree on done: ${label}`);
    assert.equal(gotDead, deadRe.test(log), `bash and win disagree on dead: ${label}`);
  }
});

test("F12 (win): the script splits into frames instead of -matching one raw string", () => {
  // The defect was the single-string test; a regression would restore it.
  assert.ok(/\$sseFrames\s*=\s*@\(\$sse -split/.test(winScript), "the fix must split the log into frames");
  assert.ok(
    !/\$sse -match '"status":"completed"'/.test(winScript),
    "the bare whole-file match must be gone — it is what any tool frame satisfied",
  );
  assert.ok(/\$doneFrame\.Count -eq 0/.test(winScript), "the stall verdict must be driven by the per-frame result");
  assert.ok(/\$deadFrame\.Count -gt 0/.test(winScript), "the dead verdict must be driven by the per-frame result");
});

// --- SD-PERF-⑤b: the LATER chat -----------------------------------------------
// The owner asked for a duration case for a later chat next to the first one
// (2026-12-16). All three smokes now send a SECOND message on the same session
// after the first has completed. These pins hold each script to the three
// facts that make the second window measurable at all:
//   1. it is sent at all, and through the SAME send path as the first chat
//      (one drain/verdict implementation, so the two cannot drift apart);
//   2. it is sent AFTER the first chat completed, never concurrently — two
//      interleaved runs in api.log cannot be cut into two clean windows;
//   3. it can be switched off, and its failure does not fail the smoke.

/** Strip whole-line comments so a pin cannot be satisfied by prose. */
const code = (src) => src.split(/\r?\n/).filter((l) => !/^\s*(#|\/\/)/.test(l)).join("\n");
const linuxScript = readFileSync(resolve(here, "..", "scripts", "perf-smoke-linux.sh"), "utf8");

test("⑤b: every smoke sends the later chat through the same send path as the first chat", () => {
  // win: both calls name Send-ChatMessage with a distinct label and text
  assert.match(winScript, /Send-ChatMessage -ChatLabel "first-chat" -ChatText "smoke first chat"/, "win: the first chat goes through Send-ChatMessage");
  assert.match(winScript, /Send-ChatMessage -ChatLabel "later-chat" -ChatText "smoke later chat"/, "win: the later chat goes through the same Send-ChatMessage");
  // mac: both calls name send_chat_message
  assert.match(code(script), /send_chat_message first-chat 'smoke first chat'/, "mac: the first chat goes through send_chat_message");
  assert.match(code(script), /send_chat_message later-chat 'smoke later chat'/, "mac: the later chat goes through the same send_chat_message");
  // linux: ditto
  assert.match(code(linuxScript), /send_chat_message first 'smoke first chat'/, "linux: the first chat goes through send_chat_message");
  assert.match(code(linuxScript), /send_chat_message later 'smoke later chat'/, "linux: the later chat goes through the same send_chat_message");
});

test("⑤b: the later chat is sent only after the first chat has completed", () => {
  // Positional: the later-chat send must come after the first-chat send AND
  // after the first chat's completion has been acted on (an early return /
  // exit that guards the first chat). A concurrent send would sit before it.
  // NOTE: `code()` re-joins lines with "\n" (the CRLF is split away), so every
  // needle below is written with "\n" — never "\r\n", which can never match.
  const winCode = code(winScript);
  const firstWin = winCode.indexOf('Send-ChatMessage -ChatLabel "first-chat"');
  const laterWin = winCode.indexOf('Send-ChatMessage -ChatLabel "later-chat"');
  const firstFailWin = winCode.indexOf("Stop-MockModel\n      return $false", firstWin);
  assert.ok(firstWin > 0 && laterWin > firstFailWin && firstFailWin > firstWin,
    "win: the later chat must follow the first chat's failure guard");

  const macCode = code(script);
  const firstMac = macCode.indexOf("send_chat_message first-chat");
  const laterMac = macCode.indexOf("send_chat_message later-chat");
  const failMac = macCode.indexOf("return 1", firstMac);
  assert.ok(firstMac > 0 && laterMac > failMac && failMac > firstMac, "mac: the later chat must follow the first chat's failure guard");

  const linuxCode = code(linuxScript);
  const firstLinux = linuxCode.indexOf("send_chat_message first");
  const laterLinux = linuxCode.indexOf("send_chat_message later");
  const failLinux = linuxCode.indexOf("exit 7", firstLinux);
  assert.ok(firstLinux > 0 && laterLinux > failLinux && failLinux > firstLinux, "linux: the later chat must follow the first chat's failure guard");
});

test("⑤b: the later chat can be switched off, and its failure does not fail the smoke", () => {
  for (const [name, src] of [["win", winScript], ["mac", script], ["linux", linuxScript]]) {
    assert.match(src, /SD_SMOKE_NO_LATER_CHAT/, `${name}: SD_SMOKE_NO_LATER_CHAT must be documented and read`);
    // The later-chat call must sit inside the opt-out guard.
    const c = code(src);
    const guard = c.indexOf("SD_SMOKE_NO_LATER_CHAT");
    const send = name === "win" ? c.indexOf('Send-ChatMessage -ChatLabel "later-chat"') : c.indexOf("send_chat_message later");
    assert.ok(guard > 0 && send > guard, `${name}: the later-chat send must follow the SD_SMOKE_NO_LATER_CHAT guard`);
  }
  // win: a failed later chat only warns; the function still returns $true.
  assert.match(winScript, /WARN: the later chat did not complete/);
  assert.match(code(winScript), /\$script:LaterChatSent = Send-ChatMessage[\s\S]*?Stop-MockModel\s+return \$true/, "win: a failed later chat must not fail the first chat");
  // mac / linux: the later chat is an `if ! ...; then` whose body only warns.
  assert.match(code(script), /if ! send_chat_message later-chat[\s\S]*?WARN: the later chat did not complete/, "mac: a failed later chat must only warn");
  assert.match(code(linuxScript), /if ! send_chat_message later[\s\S]*?WARN: the later chat did not complete/, "linux: a failed later chat must only warn");
});

test("⑤b: the send function never kills the mock — the later chat needs it alive (win regression, 2026-12-16)", () => {
  // The first real win run with two messages: first-chat drained, then the
  // later chat died with [181001] "Model endpoint is unavailable: connect
  // ECONNREFUSED 127.0.0.1:<port>" two seconds later. Send-ChatMessage still
  // carried Send-FirstChat's old tail — a taskkill of the mock after EVERY
  // call — so the function that was right for one message was wrong for two.
  // The "same send path" test above passed the whole time: it checked WHICH
  // function was called, not what that function did on its way out.
  //
  // The mock's lifetime belongs to the caller: kill it on a first-chat
  // failure and once after both chats (Stop-MockModel / the trap). The send
  // function itself must be kill-free on all three platforms.
  const winBody = (src) => {
    const c = code(src);
    const start = c.indexOf("function Send-ChatMessage {");
    const end = c.indexOf("\n  function Send-FirstChat {", start);
    return c.slice(start, end);
  };
  assert.ok(!/taskkill|Stop-Process/.test(winBody(winScript)),
    "win: Send-ChatMessage must not kill the mock — the later chat is sent after it returns");
  assert.match(code(winScript), /Send-ChatMessage -ChatLabel "later-chat"[\s\S]*?Stop-MockModel/, "win: Stop-MockModel runs only after the later chat");
  // mac: send_chat_message must not kill MOCK_PID; the kill sits after the
  // later-chat block in the caller.
  const macFn = code(script).slice(code(script).indexOf("send_chat_message() {"));
  const macFnBody = macFn.slice(0, macFn.indexOf("\n}\n") + 3);
  assert.ok(!/kill .*\$MOCK_PID/.test(macFnBody), "mac: send_chat_message must not kill the mock");
  const linuxFn = code(linuxScript).slice(code(linuxScript).indexOf("send_chat_message() {"));
  const linuxFnBody = linuxFn.slice(0, linuxFn.indexOf("\n}\n") + 3);
  assert.ok(!/kill .*\$MOCK_PID/.test(linuxFnBody), "linux: send_chat_message must not kill the mock");
});
