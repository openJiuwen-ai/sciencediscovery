// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Constrained DNA design on a real model, through the Desktop chat entry.
 *
 * The user prompt asks the Agent to evolve a 126 bp coding sequence for a
 * 42-aa fusion peptide from the all-preferred R0, changing at most three
 * synonymous codons per round for at most six rounds. This case sends the
 * prompt, collects the final answer and declared artifacts, and gates on a
 * sequence that satisfies every hard constraint and scores above the
 * documented threshold (0.8 by default; override with E2E_DNA_MIN_SCORE).
 * The per-round evolution trace is recorded as evidence; set
 * E2E_DNA_REQUIRE_EVOLUTION=1 to gate its structure too.
 */
import { writeFile } from "node:fs/promises";

import { expect } from "@playwright/test";

import { allowRealEnvException, openProjectSession, requireRealEnv, requireRealStack, test } from "./benchmark-support.ts";
import {
  api,
  cleanupDesktopFixture,
  createDesktopFixture,
  sendMessage,
  type DesktopFixture,
} from "../../../test/helpers/desktop-evolve.ts";
import {
  DNA_DESIGN_PASS_SCORE,
  DNA_DESIGN_PREFERRED_TARGET,
  DNA_DESIGN_PROMPT,
  evaluateDnaAnswer,
  type DnaAnswerEvaluation,
} from "../../../test/helpers/dna-design.ts";
import { positiveNumber } from "../../../test/helpers/deepresearchbench.ts";
import { waitForRunTerminal } from "../../../test/helpers/journeys.ts";
import { collectFinalDelivery } from "../../../test/helpers/real-delivery.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";
import { runTestCleanup } from "../../../test/helpers/test-failure.ts";

test.beforeEach(() => {
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
    throw new Error("BLOCKED: explicitly set E2E_REAL=1 or CI_ALLOW_REAL=1 before real execution");
  }
});

test.describe("DNA design on a real model", {
  tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, () => {
  /**
   * E2E-META
   * Purpose: Solve the constrained 42-aa fusion-peptide coding-DNA task on a real model and gate on a valid design above the score threshold.
   * Steps:
   *   1. Gate the real stack and model credentials, then open a Desktop Session on the configured real model.
   *   2. Send the task prompt; wait for the main Run to reach a terminal state and collect its final answer and any declared text artifacts.
   *   3. Extract 126 bp DNA candidates, check all eight hard constraints, and score each valid design with the documented preferred-codon/GC formula.
   *   4. Require a constraint-valid design whose score exceeds E2E_DNA_MIN_SCORE (default 0.8); record the evolution trace as evidence.
   * Environment: Linux Swarm stack with bubblewrap at E2E_BASE_URL, plus the Desktop Vite entry on 4176 proxied to that stack. E2E_DNA_RUN_TIMEOUT_MS bounds the main Run (default 20 minutes).
   * Type: real
   * LLM: Real configured model solves the task; wording and round format vary, and the Agent may run sandboxed tools.
   * WebSearch: not requested; the prompt forbids web search.
   * PaperSources: none.
   * MCP: platform tools if selected by the Agent; no scripted model or mocked execution.
   * OtherExternal: Configured model endpoint; sandboxed Python or shell only if the Agent chooses to use it.
   * Credentials: E2E_API_TOKEN and E2E_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
   * CostSideEffects: Billable model calls; temporary Project, Session and owned model are removed in finally.
   */
  test("DNA-DESIGN-01 constrained 42-aa peptide coding DNA scores above 0.8", { tag: "@real" }, async ({ page }, info) => {
    const budget = positiveNumber("E2E_DNA_RUN_TIMEOUT_MS", 1_200_000);
    const minScore = positiveNumber("E2E_DNA_MIN_SCORE", DNA_DESIGN_PASS_SCORE);
    const requireEvolution = process.env.E2E_DNA_REQUIRE_EVOLUTION === "1";
    test.setTimeout(budget + 300_000);

    const metrics: Record<string, unknown> = {
      case: "DNA-DESIGN-01",
      integration_status: "running",
      started_at: new Date().toISOString(),
      score_threshold: minScore,
      prompt_target_score: DNA_DESIGN_PREFERRED_TARGET,
      require_evolution_trace: requireEvolution,
    };
    const save = (name: string, data: unknown) => writeFile(info.outputPath(name), JSON.stringify(data, null, 2));

    let fixture: DesktopFixture | undefined;
    let runId: string | undefined;
    let primaryFailure: { error: unknown } | undefined;

    try {
      await requireRealStack(info);
      const modelId = process.env.E2E_MODEL_ID?.trim() || process.env.E2E_LLM_MODEL_ID?.trim();
      if (modelId) allowRealEnvException(info, "Use the configured real server-side model.");
      else requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      const thinking = realModelThinking();
      metrics.thinking = thinking;

      fixture = await createDesktopFixture(page, {
        name: "Desktop DNA design",
        model: { apiVariant: realModelApiVariant(), ...thinking },
        session: thinking,
      });
      metrics.session_id = fixture.session.id;
      metrics.model = fixture.model?.model ?? null;
      // The real Playwright entry serves the Desktop on its baseURL (4176);
      // openProjectSession uses that origin, unlike the 4178 helper default.
      await openProjectSession(page, fixture);

      const run = await sendMessage(page, fixture.session.id, DNA_DESIGN_PROMPT);
      runId = run.id;
      metrics.run_id = runId;
      const terminal = await waitForRunTerminal(page, fixture.session.id, run.id, budget);
      metrics.run_status = terminal.status;
      metrics.run_error = (terminal as { error?: string }).error ?? null;
      expect(terminal.status, `the DNA design Run should complete; received ${terminal.status}: ${String((terminal as { error?: string }).error ?? "")}`)
        .toBe("completed");

      let delivery: Awaited<ReturnType<typeof collectFinalDelivery>> | undefined;
      let deliveryError: string | undefined;
      try {
        delivery = await collectFinalDelivery(page, fixture.session.id, run.id);
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
      }
      metrics.delivery = delivery
        ? { status: delivery.status, artifacts: delivery.artifacts.map(({ logicalName, bytes }) => ({ name: logicalName, bytes })), errors: delivery.errors }
        : { error: deliveryError };

      const messageText = (content: unknown): string => typeof content === "string" ? content
        : Array.isArray(content) ? content.map((part) => (part as { text?: unknown })?.text).filter((text): text is string => typeof text === "string").join("\n") : "";
      let answer = delivery?.answer ?? "";
      if (!answer.trim()) {
        // A design Run can be followed by an automatic wake; fall back to the
        // persisted Session transcript when the final Run has no direct answer.
        try {
          const session = await api<{ messages?: Array<{ role?: string; content?: unknown }> }>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`);
          answer = (session.messages ?? []).filter((message) => message.role === "assistant").map((message) => messageText(message.content)).join("\n\n");
        } catch { /* The DOM fallback below still applies. */ }
      }
      if (!answer.trim()) {
        answer = (await page.locator(".message.assistant > .body > .text").allInnerTexts().catch(() => [])).join("\n\n");
      }
      const artifactText = (delivery?.artifacts ?? [])
        .map(({ logicalName, text }) => `\n\n--- artifact: ${logicalName} ---\n${text}`).join("");
      const answerText = [answer, artifactText].filter((part) => part.trim()).join("\n");
      await save("dna-answer.txt", answerText);
      await info.attach("dna-answer", { body: answerText, contentType: "text/plain" });
      metrics.answer_chars = answerText.length;

      const evaluation: DnaAnswerEvaluation = evaluateDnaAnswer(answerText);
      const summary = {
        sequences_found: evaluation.sequences.length,
        best_valid: evaluation.bestValid ? {
          sequence: evaluation.bestValid.sequence,
          score: evaluation.bestValid.score.score,
          preferred_codons: evaluation.bestValid.score.preferredCodons,
          gc_count: evaluation.bestValid.score.gcCount,
          gc_percent: evaluation.bestValid.score.gcFraction * 100,
          changes_from_preferred: evaluation.bestValid.changesFromPreferred,
          violations: evaluation.bestValid.violations,
        } : null,
        best_any: evaluation.bestAny ? {
          sequence: evaluation.bestAny.sequence,
          score: evaluation.bestAny.score.score,
          valid: evaluation.bestAny.valid,
          violations: evaluation.bestAny.violations,
        } : null,
        candidates: evaluation.designs.map(({ sequence, valid, score, violations, changesFromPreferred }) => ({
          sequence, valid, score: score.score, preferred_codons: score.preferredCodons, gc_count: score.gcCount,
          gc_percent: score.gcFraction * 100, changes_from_preferred: changesFromPreferred, violations,
        })),
        evolution: evaluation.evolution,
      };
      metrics.evaluation = summary;
      await save("dna-design-evaluation.json", summary);
      await info.attach("dna-design-evaluation", {
        path: info.outputPath("dna-design-evaluation.json"), contentType: "application/json",
      });

      const best = evaluation.bestValid;
      expect(best, `No valid 126 bp design was found among ${evaluation.sequences.length} candidate(s). `
        + `Best raw score=${evaluation.bestAny?.score.score ?? "n/a"} (${evaluation.bestAny?.valid ? "valid" : "invalid"}); `
        + `violations: ${JSON.stringify(evaluation.designs.map(({ violations }) => violations))}`).toBeDefined();
      expect(best!.violations, "the best design must satisfy all eight hard constraints").toEqual([]);
      expect(best!.score.score, `score ${best!.score.score.toFixed(4)} must be greater than ${minScore} `
        + `(preferred codons ${best!.score.preferredCodons}/42, GC ${(best!.score.gcFraction * 100).toFixed(2)}%)`)
        .toBeGreaterThan(minScore);
      if (requireEvolution) {
        expect(evaluation.evolution.problems, "the per-round evolution trace must obey the documented rules").toEqual([]);
        expect(evaluation.evolution.satisfied, "the answer must show an R0-rooted evolution trace").toBe(true);
      }

      metrics.integration_status = "passed";
      metrics.finished_at = new Date().toISOString();
      await save("dna-design-metrics.json", metrics);
      await info.attach("dna-design-metrics", {
        path: info.outputPath("dna-design-metrics.json"), contentType: "application/json",
      });
      // The real-E2E collector shows the score when its single metrics document
      // carries this case id and a scored evaluation.
      await save("benchmark-metrics.json", {
        schema_version: 1, benchmark: "dna-design", case: "DNA-DESIGN-01",
        integration_status: "passed", started_at: metrics.started_at, finished_at: metrics.finished_at,
        evaluation: {
          status: "scored", gating: true, score: best!.score.score,
          preferred_codons: best!.score.preferredCodons, gc_count: best!.score.gcCount,
          gc_percent: best!.score.gcFraction * 100, changes_from_preferred: best!.changesFromPreferred,
          sequence: best!.sequence,
        },
        evolution: evaluation.evolution,
      });
    } catch (error) {
      primaryFailure = { error };
      metrics.integration_status = "failed";
      metrics.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      await runTestCleanup(primaryFailure, async () => {
        metrics.finished_at = new Date().toISOString();
        await save("dna-design-metrics.json", metrics).catch(() => undefined);
        if (fixture) {
          await cleanupDesktopFixture(fixture);
        }
      });
    }
  });
});
