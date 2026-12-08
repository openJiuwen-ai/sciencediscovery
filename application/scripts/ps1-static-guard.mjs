#!/usr/bin/env node
// ps1-static-guard.mjs — structural guards for the Windows perf .ps1 files
// (they cannot execute on macOS; these checks catch the classes of paste
// damage and PS 5.1 hazards that would otherwise only surface on the
// user's win machine):
//   1. single-quote balance OUTSIDE double-quoted strings (comment-stripped)
//   2. brace balance on code
//   3. BOM-unsafe .json writes (Set-Content -Encoding utf8)
//   4. .NET -f format strings riding node -e/-p source (FormatException)
//   5. node -p + console.log double-print
//   6. non-ASCII anywhere (PS 5.1 ANSI mojibake class)
//   7. bare "$name:" inside double-quoted interpolation (scope/drive
//      qualifier ambiguity — a ParseError in both PS 5.1 and 7)
//   8. trailing comma in a param() list (ParseError before the
//      parameter block can bind)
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

  // 3. BOM-unsafe .json writes
  rawLines.forEach((l, idx) => {
    const code = stripComment(l);
    if (/Set-Content[\s\S]*\.json/.test(code) && /utf8/i.test(code)) {
      fails.push(`${f} L${idx + 1}: BOM-unsafe .json write (Set-Content utf8)`);
    }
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
}

if (fails.length) {
  console.error("ps1-static-guard: FAIL\n" + fails.join("\n"));
  process.exit(1);
}
console.log(`ps1-static-guard: OK (${files.length} file${files.length === 1 ? "" : "s"} checked)`);
