import { spawnSync } from "node:child_process";
import { access, chmod, symlink, writeFile } from "node:fs/promises";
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

  it("refuses an authorized custom output that Git does not ignore", async () => {
    const outputDirectory = path.join(
      projectRoot,
      "synthetic-unignored-output",
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "download",
        "123456",
        "--acknowledge-rights",
        "--output",
        outputDirectory,
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unless Git ignores it");
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("isolates repository discovery from inherited Git worktree variables", async () => {
    const temporaryDirectory = await useTemporaryDirectory();
    const checkedRepository = path.join(
      temporaryDirectory,
      "checked-repository",
    );
    const unrelatedRepository = path.join(
      temporaryDirectory,
      "unrelated-repository",
    );

    for (const repository of [checkedRepository, unrelatedRepository]) {
      const initialized = spawnSync("git", ["init", "--quiet", repository], {
        encoding: "utf8",
      });
      expect(initialized.status).toBe(0);
    }

    const outputDirectory = path.join(
      checkedRepository,
      "synthetic-unignored-output",
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        path.join(projectRoot, "scripts/ensure-offline-tests.mjs"),
        "--import",
        "tsx",
        "src/cli.ts",
        "download",
        "123456",
        "--acknowledge-rights",
        "--output",
        outputDirectory,
      ],
      {
        cwd: projectRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_DIR: path.join(unrelatedRepository, ".git"),
          GIT_WORK_TREE: unrelatedRepository,
        },
      },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unless Git ignores it");
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("resolves an external symlink before checking whether output is ignored", async () => {
    const temporaryDirectory = await useTemporaryDirectory();
    const repositoryLink = path.join(temporaryDirectory, "repository-link");
    const physicalOutput = path.join(
      projectRoot,
      "synthetic-symlinked-unignored-output",
    );
    await symlink(projectRoot, repositoryLink);
    const outputDirectory = path.join(
      repositoryLink,
      "synthetic-symlinked-unignored-output",
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "download",
        "123456",
        "--acknowledge-rights",
        "--output",
        outputDirectory,
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unless Git ignores it");
    await expect(access(physicalOutput)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("fails closed when Git cannot verify an output inside a repository", async () => {
    const temporaryDirectory = await useTemporaryDirectory();
    const fakeGit = path.join(temporaryDirectory, "git");
    await writeFile(fakeGit, "#!/bin/sh\nexit 2\n", { mode: 0o700 });
    await chmod(fakeGit, 0o700);
    const outputDirectory = path.join(
      projectRoot,
      "synthetic-git-error-output",
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "download",
        "123456",
        "--acknowledge-rights",
        "--output",
        outputDirectory,
      ],
      {
        cwd: projectRoot,
        encoding: "utf8",
        env: { ...process.env, PATH: temporaryDirectory },
      },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unable to verify");
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
