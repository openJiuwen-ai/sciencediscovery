import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** The pinned Swarm model wire renders MCP string results as a Python mapping. */
export async function modelToolText(content: string): Promise<string> {
  if (process.env.SCIENCE_AGENT_EXECUTOR?.trim() !== "jiuwenswarm" || !/^\{['"]result['"]:/.test(content)) return content;
  const python = process.env.SCIENCE_ST_SWARM_PYTHON || "python3";
  const script = "import ast,json,sys; print(json.dumps(ast.literal_eval(sys.argv[1])['result']))";
  const { stdout } = await execute(python, ["-c", script, content], { timeout: 5_000 });
  const result: unknown = JSON.parse(stdout);
  assert.equal(typeof result, "string", content);
  return result as string;
}
