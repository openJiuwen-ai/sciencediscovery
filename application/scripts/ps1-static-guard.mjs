#!/usr/bin/env node
// ps1-static-guard.mjs — structural guards for the Windows perf .ps1 files
// (they cannot execute on macOS; these checks catch the classes of paste
// damage and PS 5.1 hazards that would otherwise only surface on the
// user's win machine):
//   1. single-quote balance OUTSIDE double-quoted strings (comment-stripped)
//   2. brace balance on code
//   3. BOM-unsafe writes (Set-Content / Out-File -Encoding utf8, ANY target)
//   4. .NET -f format strings riding node -e/-p source (FormatException)
//   5. node -p + console.log double-print
//   6. non-ASCII anywhere (PS 5.1 ANSI mojibake class)
//   7. bare "$name:" inside double-quoted interpolation (scope/drive
//      qualifier ambiguity — a ParseError in both PS 5.1 and 7)
//   8. trailing comma in a param() list (ParseError before the
//      parameter block can bind)
//   9. a native call interposed between a pipeline and its $LASTEXITCODE read
//      (& hosts, bare `cmd /c`, and the standalone kill/util verbs this tree
//      uses — see the rule's own note on what it still cannot see)
// Exit 0 = clean; nonzero with findings = fix before shipping.
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
const fails = [];

function stripComment(line) {
  // walk the line tracking quote state; # outside quotes ends code.
  // inside double quotes, single quotes are literal data (apostrophes).
  let out = "", dq = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (dq) { out += ch; if (ch === '"') dq = false; continue; }
    if (ch === '"') { dq = true; out += ch; continue; }
    if (ch === "#") break;
    out += ch;
  }
  return out;
}

for (const f of files) {
  const src = readFileSync(f, "utf8");
  const rawLines = src.split("\n");

  // 1. quote balance: count single quotes on code with double-quoted
  //    content masked (apostrophes inside "..." are fine)
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    // mask double-quoted runs so their inner apostrophes do not count
    const masked = code.replace(/"(?:[^"]|"")*"/g, '""');
    const singles = (masked.match(/'/g) || []).length;
    if (singles % 2 !== 0) fails.push(`${f} L${idx + 1}: unbalanced single quotes: ${l.trim().slice(0, 70)}`);
  });

  // 2. brace balance on code
  let depth = 0;
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    for (const ch of code) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      if (depth < 0) { fails.push(`${f} L${idx + 1}: brace depth negative`); depth = 0; }
    }
  });
  if (depth !== 0) fails.push(`${f}: unbalanced braces depth=${depth}`);

  // 3. BOM-unsafe writes: Set-Content / Out-File with -Encoding utf8 writes an
  //    EF BB BF prefix on PS 5.1, and the SAME hazard applies whatever the
  //    target's extension is. This rule used to say ".json" only, on the
  //    reasoning that JSON.parse was the consumer that choked - which missed
  //    the worse case: a .log written that way loses its FIRST line to any
  //    ^-anchored parser, and the perf gate's session splitter is exactly
  //    that (measured: same content, BOM copy -> "no perf sessions found",
  //    exit 2, i.e. it reports a broken TOOL for a perfectly good build).
  //    So the check is on the WRITE VERB, not the filename.
  //    Add-Content is deliberately NOT here: it does not write a BOM on
  //    PS 5.1 (measured), and it is the correct append-side form.
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    if (!/\b(Set-Content|Out-File)\b/i.test(code)) return;
    // The BOM-less forms are fine and must not be flagged: they either name a
    // .NET API (WriteAllText) or PS 7's utf8NoBOM / utf8BOM encodings.
    if (!/-Encoding\s+(utf8|"utf8"|'utf8')\b/i.test(code)) return;
    if (/WriteAllText|utf8NoBOM|UTF8Encoding/i.test(code)) return;
    fails.push(`${f} L${idx + 1}: BOM-unsafe write (Set-Content/Out-File -Encoding utf8) — use WriteAllText + UTF8Encoding($false)`);
  });

  // 4. -f format strings inside node -e/-p source
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    if (/node\s+-(e|p)\b/.test(code) && /\{0\}/.test(code)) {
      fails.push(`${f} L${idx + 1}: -f format string inside node source (FormatException risk)`);
    }
  });

  // 5. node -p with console.log (undefined pollution). -e is the
  //    intended form (its stdout IS the value); only -p double-prints.
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    if (/node\s+-p\b/.test(code) && /console\.log/.test(code)) {
      fails.push(`${f} L${idx + 1}: node -p + console.log double-print`);
    }
  });

  // 6. non-ASCII anywhere in a .ps1: Windows PowerShell 5.1 reads a
  //    BOM-less file as ANSI, and multi-byte chars mojibake into invalid
  //    tokens (run 47810158837: an em dash in a comment broke the
  //    parser). .ps1 sources must stay pure ASCII: any byte 0x80+ fails.
  //    U+FEFF alone is exempt: a leading BOM is what makes PS 5.1
  //    recognize the file as UTF-8 in the first place.
  rawLines.forEach((l, idx, arr) => {
    if (idx === 0 && l.charCodeAt(0) === 0xfeff) l = l.slice(1);
    for (const ch of l) {
      if (ch.charCodeAt(0) > 127) {
        fails.push(`${f} L${idx + 1}: non-ASCII char U+${ch.charCodeAt(0).toString(16).padStart(4, "0")} (${l.trim().slice(0, 50)})`);
        break;
      }
    }
  });

  // 7. bare "$name:" inside a double-quoted string: PowerShell reads the
  //    colon as the start of a scope/drive qualifier (`$env:TEMP`,
  //    `$script:x`) and a bare name followed by `:` is a ParseError in
  //    both PS 5.1 and PS 7 (run 47843509654, perf-uninstall-check-win
  //    L50/L54: `"cannot parse $PathsFrom: ..."`). Legal neighbours do
  //    not collide: "${name}:" (delimiter'd), "$env:TEMP" (scope with a
  //    member) and a digit after the colon ("port $p:8080") all parse —
  //    only `:` followed by a non-identifier char that is not a digit
  //    fails. This rule flags the exact broken shape: a `$name` run
  //    directly followed by `:` inside a double-quoted run, where the
  //    name is not a known scope prefix followed by an identifier char.
  //    (Outside double quotes the same text is a bare token — the
  //    unquoted sweep only looks at "..." segments.)
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    let dq = false, i = 0;
    while (i < code.length) {
      const ch = code[i];
      if (ch === '"') { dq = !dq; i++; continue; }
      if (dq && ch === "$" && code[i + 1] !== "{" && code[i + 1] !== "(") {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(code.slice(i + 1));
        if (m && code[i + 1 + m[1].length] === ":") {
          const after = code[i + 2 + m[1].length];
          const isScopeRef = ["env", "global", "local", "script", "private", "function", "variable", "using"].includes(m[1]) &&
            after && /[A-Za-z_]/.test(after);
          // a digit after the colon (e.g. "port $p:8080") parses fine in
          // PS — the qualifier grammar only breaks on non-identifier,
          // non-digit characters like space or a following $var
          const isPortLike = after && /[0-9]/.test(after);
          if (!isScopeRef && !isPortLike) {
            fails.push(`${f} L${idx + 1}: bare "$${m[1]}:" in double quotes (scope/drive ambiguity; use "\${${m[1]}}:"): ${l.trim().slice(0, 70)}`);
          }
        }
      }
      i++;
    }
  });

  // 8. trailing comma in a param() list: PowerShell does not allow a
  //    comma after the last parameter entry — the next token must be a
  //    new parameter, so a `)` (even across intervening comment lines)
  //    after a comma-terminated entry is a ParseError (run 47843509654,
  //    perf-uninstall-check-win L22: `[string]$PathsFrom = "",` followed
  //    by a comment block and `)`). Swept on comment-stripped code lines
  //    between `param(` and its closing `)`; comments between entries
  //    are the exact shape that shipped, so they must not mask the comma.
  {
    let inParam = false, depth = 0, prevTrailing = false;
    rawLines.forEach((l, idx) => {
      const code = stripComment(l).trim();
      if (!code) return; // blank/comment-only lines never mask a comma
      if (!inParam) {
        if (/(^|\s)param\s*\(/.test(code)) {
          inParam = true;
          depth = 0;
        } else {
          return;
        }
      }
      for (const ch of code) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      if (depth <= 0) {
        // this line closes the param list
        if (prevTrailing) {
          fails.push(`${f} L${idx + 1}: trailing comma in param() (entry before ")" ends with ","): ${l.trim().slice(0, 70)}`);
        }
        inParam = false;
        prevTrailing = false;
        return;
      }
      prevTrailing = /,\s*$/.test(code);
    });
  }

  // 9. $LASTEXITCODE clobbered by an interposed native call.
  //    PS 5.1 KEEPS $LASTEXITCODE across a pipeline (measured: `& node -e "exit 3"
  //    | Out-String` still leaves 3, assigned or not), so piping is not the
  //    hazard. The hazard is that any LATER native command overwrites it.
  //    Tee-Run captures a block's exit code to decide whether the chain
  //    continues, so a native command slipping in between the pipeline and the
  //    read makes it record a different gate's verdict — silently.
  //
  //    Scope is deliberately ONE LINE. A multi-line back-scan cannot tell
  //    "the pipeline this read belongs to" from "the previous step's pipeline",
  //    and flagged exactly that correct shape on its first run
  //    (perf-real-first-chat-win.ps1: `& node $Gate ... | Tee-Object` then
  //    `$gateRc = $LASTEXITCODE` — right code, false positive). A guard that
  //    cries wolf on the prescribed form is worse than no guard.
  //    The single-line form it does catch is a real mistake:
  //      & $Block | Out-String; & node -e "exit 0"; $rc = $LASTEXITCODE
  //
  //    WHAT THIS RULE DOES NOT SEE (recorded so "clean" is not read as "no
  //    interposed call"): the matcher knows the &-invoked hosts and the bare
  //    `node -e/-p` form, plus the bare `cmd /c` and the standalone kill/util
  //    verbs this tree actually uses (see NATIVE_STANDALONE below). A clobber
  //    by an arbitrary native binary — `& $exe`, `& git`, `& uv`, a bare
  //    `python x.py` — is still invisible. That gap is the trade this rule
  //    makes to avoid firing on the prescribed shapes; it is not an oversight.
  //
  //    NATIVE_STANDALONE anchors at a STATEMENT START (after `;`, `|`, or the
  //    beginning) on purpose. An unanchored `.exe`/`python` token matches
  //    inside quoted DATA — a line like
  //      & $Block | Out-String; $note = "see setup.exe"; $rc = $LASTEXITCODE
  //    is correct code and was flagged by the first draft of this widening.
  //    A guard that fires on the prescribed shape teaches authors to route
  //    around it, so the token must be in command position to count.
  //    `& <anything>` is in command position by construction: the call
  //    operator cannot introduce data, so every `& x` after the pipe is a
  //    native-or-cmdlet execution. Cmdlets do not touch $LASTEXITCODE, but
  //    distinguishing them needs type knowledge this static pass does not
  //    have — and a cmdlet there is pointless anyway, so flag the shape.
  const NATIVE_STANDALONE =
    /(?:^|[;|]\s*)(?:&(?!\s*")|cmd(?:\.exe)?\s+\/[cCkK]\b|taskkill\b|tasklist\b|stop-process\b|git\s+\w|uv\s+\w|python\b|py\s+\w|\S+\.exe\b)/i;
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    if (!/\$LASTEXITCODE/.test(code)) return;
    const pipeAt = code.search(/\|[^|]*Out-String|Tee-Object/);
    if (pipeAt < 0) return;
    // a native invocation AFTER the pipe and BEFORE the read, on the same line
    const after = code.slice(pipeAt);
    if (
      /\b&\s*(node|pwsh|powershell|cmd)\b|\bnode\s+(-e|-p|"|\()/.test(after) ||
      NATIVE_STANDALONE.test(after)
    ) {
      fails.push(`${f} L${idx + 1}: native call after the pipeline and before the $LASTEXITCODE read — it overwrites the code being captured (measured: it reads as the SECOND command's code)`);
    }
  });
}

if (fails.length) {
  console.error("ps1-static-guard: FAIL\n" + fails.join("\n"));
  process.exit(1);
}
console.log(`ps1-static-guard: OK (${files.length} file${files.length === 1 ? "" : "s"} checked)`);
