import { spawn, spawnSync } from "node:child_process";
import { access, chmod, mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { acquireOutputLock } from "../src/downloader/output-lock.js";
import { prepareSafeOutput } from "../src/downloader/safe-output.js";
import { useTemporaryDirectory } from "./support/temporary-directory.js";

describe("output lock", () => {
  it("rejects an output root that other local users can replace", async () => {
    const outputDirectory = await useTemporaryDirectory();
    await chmod(outputDirectory, 0o777);

    await expect(prepareSafeOutput(outputDirectory)).rejects.toThrow(
      /group- or world-writable/iu,
    );
    await expect(
      access(path.join(outputDirectory, ".photoplus")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a private output below a replaceable ancestor", async () => {
    const replaceableParent = await useTemporaryDirectory();
    const outputDirectory = path.join(replaceableParent, "private-output");
    await mkdir(outputDirectory, { mode: 0o700 });
    await chmod(replaceableParent, 0o777);

    await expect(prepareSafeOutput(outputDirectory)).rejects.toThrow(
      /replaceable group- or world-writable/iu,
    );
    await expect(
      access(path.join(outputDirectory, ".photoplus")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not create a missing output below a replaceable ancestor", async () => {
    const replaceableParent = await useTemporaryDirectory();
    const outputDirectory = path.join(replaceableParent, "missing-output");
    await chmod(replaceableParent, 0o777);

    await expect(prepareSafeOutput(outputDirectory)).rejects.toThrow(
      /replaceable group- or world-writable/iu,
    );
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("is released by the OS after a lock holder is killed", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const projectRoot = path.resolve(import.meta.dirname, "..");
    const lockModule = pathToFileURL(
      path.join(projectRoot, "src/downloader/output-lock.ts"),
    ).href;
    const script = `
      const { acquireOutputLock } = await import(${JSON.stringify(lockModule)});
      const held = await acquireOutputLock(${JSON.stringify(layout.managedDirectory)});
      process.stdout.write("locked\\n");
      setInterval(() => void held, 1000);
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd: projectRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", (chunk: Buffer) => {
          expect(chunk.toString("utf8")).toContain("locked");
          resolve();
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          reject(
            new Error(
              `Lock holder exited before acquiring the lock (${code}): ${stderr}`,
            ),
          );
        });
      });

      await expect(acquireOutputLock(layout.managedDirectory)).rejects.toThrow(
        /Another downloader/iu,
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) =>
          child.once("exit", () => resolve()),
        );
        child.kill("SIGKILL");
        await exited;
      }
    }

    const recovered = await acquireOutputLock(layout.managedDirectory);
    await recovered.release();
  });

  it("refuses a second live downloader for the same output", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const lock = await acquireOutputLock(layout.managedDirectory);
    const managedAlias = path.join(outputDirectory, "managed-alias");
    await symlink(layout.managedDirectory, managedAlias);

    try {
      await expect(acquireOutputLock(managedAlias)).rejects.toThrow(
        /Another downloader/iu,
      );

      const projectRoot = path.resolve(import.meta.dirname, "..");
      const lockModule = pathToFileURL(
        path.join(projectRoot, "src/downloader/output-lock.ts"),
      ).href;
      const probe = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
            const { acquireOutputLock } = await import(${JSON.stringify(lockModule)});
            try {
              const acquired = await acquireOutputLock(${JSON.stringify(layout.managedDirectory)});
              await acquired.release();
              process.stdout.write("ACQUIRED\\n");
            } catch {
              process.stdout.write("BLOCKED\\n");
            }
          `,
        ],
        { cwd: projectRoot, encoding: "utf8" },
      );

      expect(probe.status).toBe(0);
      expect(probe.stdout).toBe("BLOCKED\n");
    } finally {
      await lock.release();
    }
  });
});
