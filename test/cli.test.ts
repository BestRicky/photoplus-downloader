import { spawnSync } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { useTemporaryDirectory } from "./support/temporary-directory.js";

const projectRoot = path.resolve(import.meta.dirname, "..");

describe("CLI", () => {
  it("refuses download before filesystem or network access without rights acknowledgement", async () => {
    const temporaryDirectory = await useTemporaryDirectory();
    const outputDirectory = path.join(temporaryDirectory, "output");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "download",
        "123456",
        "--output",
        outputDirectory,
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Refusing network access");
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
