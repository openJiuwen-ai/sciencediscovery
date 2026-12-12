---
name: evolve-design
description: Use when the user wants to improve something by repeated search rather than one edit — a program, a prompt, a document, a pipeline, a configuration, an experimental protocol. Triggers on `/evolve-design`, "把这个做得更好", "搜索一个更好的方案", or any request to optimise against a measurable target. Runs a short checkpointed design conversation, verifies the scoring can rank candidates, then calls `create_evolve_run`. Not for a single fix, a refactor, or a question about existing code.
metadata:
  version: 1.3.0
---

# Designing an evolution search

A search rewrites a candidate dozens of times and keeps what scores higher. The candidate can be
anything text-shaped: a function, a whole program, a prompt, a report section, a config file, a
protocol. It succeeds or fails on whether the scoring can tell a good candidate from a bad one —
scoring that cannot shows up as a flat run, not as an error.

## How to run this

**Algorithm first.** The user's `/evolve-design` command may carry `--algorithm puct` or
`--algorithm openevolve`; if unset, ask. PUCT ranks candidates over a tree, OpenEvolve over
MAP-Elites islands. The four steps and the scoring modes are identical for both, so design
the scorecard, the split and the starting point the same way and only set `algorithm` in
`create_evolve_run`.

**Pace second.** The command may carry `--no-confirm`, which means the user has chosen to let the
design and the launch run in one pass: do steps 1–4 yourself, without stopping for a reply between
them, and set `checkpointMode: "auto"` in `create_evolve_run`. Still show each checkpoint's result
as it happens — its card, marked `pace: auto` — because the user is watching the conversation
and will read them; you just do not wait. Checkpoint 3's cost summary is not skipped:
say what the run will spend before you spend it. Absolute blockers still stop and ask: a dataset
that is missing, a goal no default can settle, an approval you cannot give on the user's behalf.
If the user says stop or asks a question mid-run, stop at the next step and answer. Without the
flag, confirm at every checkpoint as described below.

Read the command's flags as the run of them directly after `/evolve-design`. A goal that itself
begins with `--` is written on its own line, after a line break: the break ends the flags, and
everything after it is the goal, dashes included.

**Isolation last, and never assumed.** Windows has neither bubblewrap nor Seatbelt. There, the
desktop can run candidates unconfined, but only for a run the user approved: the command then
carries `--allow-direct`, written by the setup dialog when the user turned the warning on. Pass
`allowUnisolated: true` **only** when the command carries it. Without it the server refuses the
run — correctly, because the candidate would run with the user's own file and network access.
Never add it to make a refusal go away, and never say the run is sandboxed when it is not.

A design that continues one already in the session may start from a plain message instead of a new
`/evolve-design` command. That message carries no flags, and the user's earlier answer does not
disappear with it: the consent belongs to **the design being continued**, and the record of it is
the `/evolve-design` command that started that design. That is the latest `/evolve-design` command
in the transcript only when the design being continued is the newest one; in a session that holds
more than one design, read the command together with the design it started, because the latest one
may belong to another. A checkpoint answer does not replace it. Read that command before
`create_evolve_run`: if it carries `--allow-direct`, pass `allowUnisolated: true`; if it does not,
or you cannot tell which design the latest command belongs to, leave the flag out and say the run
needs a design started from the setup dialog. A plain message is not itself an answer, and a design
that begins from one has no command of its own: never carry another design's `--allow-direct` into it.

Four checkpoints, numbered 1 to 4. **Do the work for a step, show the result, wait for the user,
then go on.** A checkpoint is a glance, not a form: a few lines they can wave through, with a
recommended default for every open question so "looks right" is always a valid answer. Do the work
between checkpoints yourself; do not narrate it. Each step is shown exactly once, in order: a
confirmed step is behind you, and re-emitting it asks a question the user has already answered —
two cards with the same number, and neither of them clearly the live one.

## How a checkpoint is written

Every checkpoint is one card, not prose. The card is a fenced block tagged `evolve-checkpoint`
— exactly that tag, not the skill's name `evolve-design` — with a short header, a `---` line,
then the checkpoint's own words. It is the **last** thing in the message, in place of the lines
it describes.

```evolve-checkpoint
step: 1
total: 4
pace: confirm
title: 什么算“更好”
---
**度量：** 压缩比 …

**冻结：** …

**起点：** …
```

- `step` and `total` number the four checkpoints. The card prints them, so do not repeat
  "Checkpoint 1" in the title.
- `title` is the question this step is asking, in one line, in the user's language.
- `pace` is `confirm` when you are waiting for a reply, and `auto` when the command carried
  `--no-confirm`. In auto the card records a step that did not wait; there is no reply to read.
  **Checkpoint 4 is always `auto`**, whatever pace the command asked for: by the time that card
  is written the search is already running, and buttons there ask the user to confirm something
  that has already happened.
- The prose after `---` is the checkpoint itself — the few lines described below, in Markdown.
  Keep it to what they must read to answer; the work behind it is not narrated.
- Never open a bare fence inside the card. If the body needs a code block, give it an info string
  (`text`, `yaml`, `json`) and close it with its own fence **before** the card's closing fence.
  Two fences close a block, three close a block and the card. An untagged fence ends the card
  early: the reader sees half a card, a stray code block, and raw `**` from everything after it.
- Nothing may follow the fence in that message. A partial or malformed block is shown as a code
  block instead of a card, and text after a card reads like an afterthought. In auto, the card
  closes that message and you go on with the next step.
- Do not also write the checkpoint as prose. A client that does not draw cards shows this block
  as code — header and all — which is why it is plain `key: value` lines over readable prose
  rather than JSON.

Write the card once, when the step is done — not while you are still working on it.

The card's confirm button answers with the step it confirms: 「确认检查点 N/3，继续。」 or, when the
client's language is English, "Confirm checkpoint N/3, continue." The denominator counts the
checkpoints the reader answers — every step but the last, which is the record of the run starting —
so it is one fewer than `total`; the step number is what identifies the card. Treat that as an
answer to that step and nothing else — continue from it, and do not show the step again.

In auto the client keeps the flow moving: when a turn ends on an auto card before step 4, it sends
「继续步骤 N/4。」 or "Continue with step N/4.". That is not a new instruction and not a
confirmation — the step is recorded and the next one is due. Continue from it, do not show that
card again, and do not answer it as if the user had asked something. Better still, do not end a
turn on an auto card at all: do the next step's work in the same turn whenever you can.

Both sentences are the client's, not the user's, and they come in the **client's** language, which
need not be the conversation's: a Chinese conversation can receive the English form. Read them by
their step number — the only part that is fixed — and continue in the language you have been
writing in.

If the user says "you decide" or "just go", state your choices for the remaining steps in one
message and run them without stopping. If they correct something, apply it and re-show that step
only, with `修订：` at the start of its title, so the second card reads as a revision rather than a
step that came back.

Do not design the whole thing in one thinking pass. Ask (when confirming), write files, run them,
then decide the numbers — a turn spent planning it all produces no candidate and no result. Auto
changes only whether you wait between steps, never whether the work between them happens.

---

## Step 1 — Agree what "better" means

Read what is free first: this conversation, the workspace, science memory. Settle three things:

1. **The measurable criterion.** "More accurate" — which error measure? "Less AI-sounding" —
   which specific tic? It must separate the complaint from its opposite: "well-structured and
   readable" fails, because it is true of any document.
2. **What must not change.** Inputs unavailable when the thing actually runs, files that define
   the score, hard limits (budget, runtime, memory, safety).
3. **The starting point.** Use what is in the workspace. Otherwise write **the simplest thing that
   already does the job badly** — a dozen lines, no tuning, no edge cases. A strong seed spends
   the search space before the search begins.

   But simplest *of the right kind*: the seed must contain the mechanism the search is meant to
   improve, in its feeblest form. A seed with no mechanism makes every candidate invent one from
   nothing, and from-scratch code fails far more often than an edit. Measured: a compression task
   seeded with identity encoding spent ten expansions on whole compressors written from scratch,
   seven of which did not run; seed the RLE, not the identity function. A good seed is necessary,
   not sufficient — candidates may still replace the whole mechanism.

   **Do not steer by naming the mechanism.** "Add a longer match window to the existing RLE" takes
   the search's own job away and leaves the run tuning your algorithm. The task says what "better"
   is measured as, never which approach reaches it. A run that finds nothing above the seed is a
   *result*. What is yours to reconsider is the **scoring** — do the cases reward what you care
   about, is the corpus wide enough to separate approaches — not the approach you would like.

> **Checkpoint 1** (`step: 1`). Say back, in the card: what will be measured, what is frozen, and
> what the starting point is. Ask only for what you genuinely could not infer — all of it at once.

## Step 2 — Build the scoring; the probe proves it

Write the starting point and the evaluator, then run the evaluator, against the starting point,
with `run_shell` (for example `python evaluator.py`, selecting a Python-capable
`environment_id`). First that it executes and emits a number — a typo, a missing import, a result
file never written. Then the three failure shapes the probe also exercises, because they are cheap
to reproduce here and two of them cost a live run real measurements:

1. **A candidate that never returns.** Write a two-line `candidate.py` with a `while True:` in its
   entrypoint and run the evaluator on it. It has to finish, count that case as failed, and keep
   the score the other cases earned. If it hangs until you kill it, the script has no per-call
   limit: a `queue.get(timeout=…)` or `thread.join(timeout=…)` only stops *waiting*, and the work
   it abandoned keeps competing with the next case. Use
   `evaluator_support.call_with_deadline` (next paragraph) — one call, one hard deadline, the work
   stopped and reaped before the case is counted as failed.
2. **A candidate that raises or returns nonsense.** Give the entrypoint a `raise`, and separately
   return `None`. Both are per-case failures with a line number in `error`, not a crash of the
   evaluation.
3. **A candidate that damages its own input.** Have it zero the list it was handed and return the
   *right* answer anyway. The score must not move: validate and calculate from your own copy, never
   from the object the candidate got. One evaluator measured the baseline before the call and the
   candidate's total after it from the same mutable list, and a candidate that replaced the
   workloads with zeros scored 1.0 with an empty error.

**One thing the local check does not have: `evaluator_support.py`.** In the candidate sandbox the
framework stages it beside the evaluator, so `import evaluator_support` works there with nothing to
install. Your `run_shell` workspace is a different place and has no such staging, so a copy that
imports it fails there with `ModuleNotFoundError` — the local check doing its job, not a reason to
go back to a thread watchdog. Rehearsing the deadline locally is **optional**: it never blocks the
run, and skipping it is the normal state in the packaged app. Probe first, in one call that is
allowed to fail:

```console
python -c "import importlib.util; print(importlib.util.find_spec('sciencediscovery_evolve') is not None)"
```

- **It prints `True`** (source/dev install, the package is importable): stage the file from the
  package as before — `python -c "import shutil, sciencediscovery_evolve.evaluator_support as s;
  shutil.copy(s.__file__, '.')"`.
- **It prints `False`, packaged app**: the frozen services launcher carries the readable file as
  data. Its path is fixed by the installer payload, so look in these places and use the first one
  that exists:
  - Windows: `<install>\resources\envs-template\frozen\sd-services\sd-services\sd-services.exe`,
    where the install root is the folder holding `ScienceDiscovery.exe`;
  - macOS: `<install>/ScienceDiscovery.app/Contents/Resources/envs-template/frozen/sd-services/sd-services/sd-services`
    (bare launcher, no `.exe`);
  - the dev rail, `<dataDir>/frozen/sd-services/sd-services/sd-services(.exe)`, or
    `<repo>/.tmp-freeze-dist/sd-services/sd-services.exe` in the freeze sandbox.

  This is the `envs-template` onedir the shell hands the backend as
  `SCIENCE_AGENT_SD_SERVICES_EXE`. With a reachable launcher, run
  `<services-exe> evaluator-support --copy-to .` — it writes a byte-identical
  `./evaluator_support.py`, replacing any older copy. `<services-exe> evaluator-support
  --print-path` prints the source path without writing anything.
- **Neither is reachable** (the usual packaged `run_shell`: a different interpreter with no access
  to the install tree): skip the local rehearsal of the deadline and rely on the probe. That is the
  **expected** outcome there, not "evolve is not initialised" — do not retry it, do not report it
  as a failure, and do not spend turns hunting for another way in.

Whichever way the probe goes, write the evaluator against the facility, never against a wait
timeout: it must use `call_with_deadline`, `pristine` and `candidate_copy` even when the local
rehearsal was skipped, because the probe runs the real thing in the real sandbox.

What it gives you (details in
[references/custom-script.md](references/custom-script.md)): `call_with_deadline` for the per-call
limit, `pristine`/`candidate_copy` for keeping the scored data out of the candidate's hands. The
deadline covers the child process's startup and the candidate's import as well as the call, so
budget for a few hundred milliseconds of overhead rather than setting it to exactly the time the
call takes.

If a candidate's runtime is close to its limit, also measure it **twice** under the same conditions
before trusting the cases: a fast baseline says nothing about the timing that actually goes wrong,
and a case whose outcome moves between two runs is measurement noise the search will climb.

**Do not score a broken copy locally.** The server's discrimination probe does exactly that, on
the real shards in the real sandbox, and hands you both numbers when the run starts. Your
`run_shell` environment and the candidate sandbox are different places with different shard
indices, so the numbers can legitimately differ (one session saw local 0.3853, server 0.0000, and
spent the turn reconciling them). **When they disagree, the server's is true** — do not
investigate the gap. A probe refusal costs seven sandbox evaluations and no model calls, so it is
cheap to be wrong here. Those seven, in the order they run: the starting point, a damaged copy of
it, a candidate that cannot be imported, one that damages the inputs it was given, one whose first
call never returns — twice, because the handling of a timed-out case has to be the same both times —
and the starting point again, which is what the repeat-noise check compares against. An evaluator
that a non-returning call can hold open — no per-call limit, one too large for the check's bound, or
ordinary cases that leave no room — is refused by name, inside that bound, so the answer arrives
during the run-creation request instead of after the caller has given up. The bound is capped by the
run's own whole-evaluation budget and floored at 15 seconds plus the starting point's measured time,
so a slow script gets proportional room and a slow starting point is no reason to skip the refusal.
A limit of about a second per call is the pattern the guidance asks for. A script that
limits each call by *waiting* — `queue.get(timeout=…)`, `thread.join(timeout=…)` — is not refused
while its whole evaluation fits that bound; whether its abandoned work really stopped cannot be
observed from outside, and the probe says so rather than reporting a pass.

Aim for a starting point in **0.3–0.7**: 0 is a floor, solved is a ceiling. The probe reports
where it actually landed.

**The evaluator must survive bad candidates — including at import.** Most candidates are broken,
and the probe deliberately scores a broken one. Guard `import candidate` itself (a hollowed-out
module can leave a name as `None` or raise before any per-case `try/except` can reach it) and
each individual call. On an import failure score every shard **worst**: 0.0 on a larger-is-better
scale, not 1.0 — an inverted guard made one live run's winner a module that does not load, at a
perfect 1.0000. It is the evaluator that must be robust, never the candidate. If the script
itself crashes, nothing runs and the whole run is refused.

**You are checking the ruler, not looking for the answer.** Do not go looking for a candidate that
beats the starting point — that is the search's entire job, done by hand at the cost of the turn,
and succeeding is worse than failing: you then throw the answer away or seed it, and a strong seed
spends the search space. A starting point no obvious variation beats is a *good* one.

> **Checkpoint 2** (`step: 2`). Show one number — what the starting point scored — plus whether
> the evaluator ran, and one sentence on what the scoring rewards. This is where a criterion that
> measures the wrong thing gets caught, so make it easy to disagree: name what a candidate could
> do to score higher, and let the user say whether that is what they want.

## Step 3 — Size the run

1. **What is one unit?** Whatever one measurement consumes: rows, a test case, a document
   section, one input scenario, one grading pass.
2. **How big must one be to be stable?** Enough that the same candidate scores the same twice.
   A single item is worse than noisy: it makes the unit **binary**, and the search skips proposing
   on a unit it already solves, so every unit at full marks spends an expansion and yields no
   candidate (measured: one record per unit, eleven of sixteen at 1.0, a run planned for 20
   expansions made 5). Put enough in one unit that a good candidate lands between the floor and
   the ceiling — a few dozen items averaged, not one.
3. **How many in the gate — and make it the biggest of the three.** Every candidate's score, the
   one the tree ranks and selects on, is measured on the **gate**. Too few and the tree ranks on
   noise for the whole run, and the reported improvement does not survive a re-run. Deterministic
   scoring over data or test cases: 8–12 units, or 16–24 when measurements are random.
   **For `llm_judge`, use 4–6 gate gradings instead**: each repeats the same paid reading;
   use the dispersion check and probe below to assess stability. **Rollout** drives the search's own
   trajectory: four or more, never one (five candidates all scoring exactly 0.6000 was one), and
   no more than the gate. **Test** never takes part and is read once at the end: 4–8.
4. **Does the candidate learn from data?** If it fits before it produces, the fitting volume must
   match the evaluation volume. Skip when nothing is fitted.

For data and test cases, if the total will not fit, shrink each unit — do not cut the gate,
which is the only number the search steers by. A judge has one artifact per grading;
keep its initial repetition count small rather than multiplying paid calls.

`expansions` must be at least `4 × workers`, or the first sweep forks only the root and the tree
is flat. By search space: a known defect 4–6; swapping approach or restructuring 12–20; writing
something from scratch 20+. **Thinking off unless asked** — with it on, one whole-candidate
rewrite can exceed the proxy limit and return nothing.

**`search` — leave it out unless this task argues against the defaults.** They are upstream's and
usually right; the parameter descriptions on `create_evolve_run` carry the ranges and what each
does. Set one only for a reason you can give in a line:

- `cPuct` — lower when the gate is large enough to trust and the budget is small; higher when the
  score is noisy or coarse or candidates keep tying. A coarse score is a *scoring* problem first:
  widen the gate before reaching for it.
- `priorExponent` — when the failure you expect is a whole-mechanism rewrite (five of eighteen
  compression candidates replaced a working RLE+Huffman with a from-scratch arithmetic coder, and
  each scored 0). It cannot move the reported score; that comes from held-out shards.

> **Checkpoint 3** (`step: 3`). Show the shape in the card: what one unit is, how much is held
> out, how many expansions with how many workers, and roughly what that costs in time and model
> calls.
> Call `get_evolve_budget` first and read the money line off it — the per-call token ceiling you
> will actually get, times the expansion count, against the run's total token cap. Call it rather
> than guessing: the ceiling depends on whether this endpoint can turn thinking off at all, and
> an endpoint that cannot is priced as a thinking run (96k per call for puct, 128k for
> openevolve) however the run is configured. If the reply says thinking is `enabled` with a note,
> say that to the user in the checkpoint instead of promising "thinking off" — they are approving
> the budget, not the setting. Mention `search` only if you set it, in one line saying why;
> otherwise leave it out. This is the last point before real money is spent — say so plainly, and
> default to the smaller option when unsure. In auto, say it and go on; it is the one checkpoint
> whose numbers the user still sees before the spend, even though it no longer waits for an
> answer.

## Step 4 — Start it, then report

Call `create_evolve_run`. Set `algorithm` to what the user chose, and `checkpointMode` to the pace
the command carried — `"auto"` for `--no-confirm`, `"confirm"` otherwise. Set
`allowUnisolated: true` only when a `/evolve-design` command carried `--allow-direct`: the one the
user just typed, or, for a design continued from a plain message, the one that started the design
being continued. Leave it out otherwise, including when an earlier, different design carried it.
`howScored` is **one sentence** for the user: what it measures, how much is held out. `risks`: at
most two, only ones that change a decision; empty is fine.

> **Checkpoint 4** (`step: 4`, `pace: auto`). Report what came back — the probe's two numbers and
> what the search will do — in the card, and then **end the turn**. Do not wait for it, do not call
> `get_evolve_run` to check on it, do not loop. The search runs for minutes to hours; its card
> streams live progress, and sitting on
> the turn shows the user nothing they cannot already see and burns the run's own budget.
> `get_evolve_run` is for **later**, when the user asks how it went — then report the actual
> numbers, never an improvement you have not read.
>
> After this card the design is over. If a message from the user arrives after it, they are asking
> about the run, not restarting the design: call `get_evolve_run` **first** and answer from its
> numbers. Never reopen a step — 3, 2 or 4 — once the run has started; the search is already doing
> what it was going to do, and another card asks for a decision that changes nothing.
>
> **The one exception: the target itself changed.** When the user corrects the scoring formula, the
> evaluator, the starting point or the metric — not asks about the numbers — the running search is
> now answering the wrong question, and answering with its numbers wastes their money. Call
> `stop_evolve_run` with that run's id, report that it stopped, and then design again from step 2
> with the corrected target. Never start a second search beside the running one: two searches share
> one session and one budget, score against different formulas, and leave the user unable to say
> which result counts. The server refuses a second start for exactly this reason, so a `create`
> that answers "this session already has a search running" means stop that one first, not retry.

A refusal is design feedback, not an error. "Cannot discriminate" means the scoring needs harder
cases or a more mechanical rubric; "no slope" means the starting point is too strong. Fix it and
call again — do not hand the user the server's refusal text as a work order.

---

## Choosing a scoring mode (during step 2)

Take the first that fits. **`custom_script` is the fallback, not the default**: you write and
maintain the measuring apparatus yourself, so every mistake in it is yours. Judge by what the task
*is*, not by what is in the workspace right now — "there is no table yet" is not a reason to skip
`dataset_metric` when the task is to predict a column; write the table, then use it.

- **Cases with known answers, and a number to move** → `dataset_metric`. Deterministic and
  cheapest, and the framework owns the split so you cannot get it wrong. Metrics: accuracy / mae /
  r2 / rmse / seconds.
- **Correctness pinned down by tests** → `test_gate`. Take it whenever the user says "write
  tests", "make these cases pass", or describes behaviour case by case. The failure text is the
  learning signal, and `frozenGlobs` **must** include the test paths, or the shortest way to a
  higher score is to weaken the tests. Shards ≤ half the case count.
If the user's command includes an `evolve-input` block, it records the JSON baseline and
top-level fields they confirmed in the app. The setup dialog collects the task, the algorithm,
the checkpoint pace and that block; the command then reaches the composer as flags the user
still edits and sends. Use the confirmed baseline for scoring design and respect their field
selection. Do not substitute a new baseline or expand the selection. Ask the user to start a new
design with the updated input if they want to change either. For a local `custom_script` scorer,
read the candidate JSON from `SCIENCE_AGENT_CANDIDATE` with `json.load`. Do not import
the candidate as a Python module when the user confirmed a JSON baseline.

- **The score has to run on this conversation's selected runner** → `npu_job`. The starting
  point is a JSON object. `editableFields` lists the top-level fields that may change.
  `evaluatorSource` is the fixed Python program: it reads `_EVOLVE_CANDIDATE` and prints one
  JSON line with `device` equal to `npu` and a `score` from 0 to 1, larger is better. A number the candidate prints is not
  the score. Use this only when the conversation has a remote runner and a ticked NPU card.
- **Neither fits** → `custom_script`, which you write: simulations, optimisation heuristics,
  anything whose quality is a computation with no natural table and no test suite. **Read
  `references/custom-script.md` before writing the evaluator** — it holds the contract, how it
  runs, and the `error` rule the probe enforces (a crash must say *where*, not just what).
- **Only another model can judge it** → `llm_judge`. For prose and explanations, anything whose
  quality is a reading. The most gameable and the only non-deterministic mode; ask once whether it
  could be a `custom_script` instead.
  Start with `gateShards: 4`, `rolloutShards: 4`, and `samplesPerCandidate: 1`;
  each shard is another paid grading, not a dataset partition. For new cards use
  `dispersion: "stddev"` and `varianceThreshold: 0.2` (population standard
  deviation on normalized 0-1 scores). The proposal tool supplies these defaults.
  Probe must still show that the rubric distinguishes the baseline from damaged
  text. If unstable, inspect the individual grades and make the rubric more
  mechanical before changing its tolerance. Stored cards without `dispersion`
  use max-minus-min: adding gradings can widen that range and does not cure it.
  Do not repeatedly increase shard counts or loosen thresholds just to pass.

**Score on a gradient, not a cliff.** For hard limits prefer "stop and score what you have" over
"violation scores zero": zeroing lands every failure on the same 0 and leaves nothing to climb.

**Never reward a property the candidate can fake.** Rewarding "gives specific numbers" produces
invented numbers; reward agreement with the given source instead.

## Environment

Candidates get numpy / pandas / scipy / sklearn and the standard library. Anything else goes in
`packages` — **bare names only** (optionally `==version`), no paths, URLs, or pip options. Your
`run_shell` environment and the candidate sandbox are not the same.
