import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const workflowSchema = z.object({
  jobs: z.object({
    "benchmark-tests": z.object({
      steps: z.array(
        z.object({
          run: z.string().optional(),
          uses: z.string().optional(),
          with: z.record(z.string(), z.unknown()).optional(),
        })
      ),
    }),
  }),
});

describe("Python benchmark workflow contract", () => {
  it("runs complete locked Python discovery alongside Node 26 benchmarks", () => {
    // Given: the benchmark job consumed by CI
    const workflow = workflowSchema.parse(
      parse(readFileSync(".github/workflows/code-quality.yml", "utf8"))
    );
    const { steps } = workflow.jobs["benchmark-tests"];

    // When: runtime setup and benchmark test commands are selected
    // (matched by action name so action tag bumps don't break the contract)
    const findAction = (name: string) =>
      steps.find((step) => step.uses?.startsWith(`${name}@`));
    const node = findAction("actions/setup-node");
    const python = findAction("actions/setup-python");
    const uv = findAction("astral-sh/setup-uv");
    const commands = steps.flatMap((step) => (step.run ? [step.run] : []));

    // Then: both benchmark suites run with their locked runtime contracts
    expect(node?.with?.["node-version"]).toBe(26);
    expect(python?.with?.["python-version"]).toBe("3.12");
    expect(uv?.with?.version).toBe("0.13.13");
    expect(commands).toContain(
      "sudo apt-get update && sudo apt-get install --yes --no-install-recommends librsvg2-bin"
    );
    expect(commands).toContain("uv sync --locked --only-group benchmark-test");
    expect(commands).toContain("uv run --locked --no-sync pytest");
    expect(commands).toContain("pnpm test:benchmarks");
  });
});
