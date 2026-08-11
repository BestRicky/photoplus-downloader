import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const temporaryDirectory = await mkdtemp(
  path.join(tmpdir(), "photoplus-package-"),
);

function run(command, arguments_, cwd = projectRoot) {
  const result = spawnSync(command, arguments_, {
    cwd,
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(
      `${command} ${arguments_.join(" ")} failed:\n${result.stdout}${result.stderr}`,
    );
  }

  return result.stdout;
}

try {
  run("pnpm", ["pack", "--pack-destination", temporaryDirectory]);
  const archives = (await readdir(temporaryDirectory)).filter((name) =>
    name.endsWith(".tgz"),
  );

  if (archives.length !== 1 || !archives[0]) {
    throw new Error("Package verification expected exactly one tarball");
  }

  const archive = path.join(temporaryDirectory, archives[0]);
  const entries = run("tar", ["-tzf", archive]).split("\n").filter(Boolean);
  const forbidden = entries.filter((entry) =>
    /^package\/(?:\.github|docs\/research|downloads|scripts|src|test)(?:\/|$)/u.test(
      entry,
    ),
  );

  if (forbidden.length > 0) {
    throw new Error(
      `Package contains private or development-only paths: ${forbidden.join(", ")}`,
    );
  }

  for (const required of [
    "package/LICENSE",
    "package/README.md",
    "package/SECURITY.md",
    "package/dist/cli.js",
    "package/docs/README.zh-CN.md",
    "package/docs/protocol.md",
    "package/docs/spec.md",
  ]) {
    if (!entries.includes(required)) {
      throw new Error(`Package is missing ${required}`);
    }
  }

  const extracted = path.join(temporaryDirectory, "extracted");
  await mkdir(extracted);
  run("tar", ["-xzf", archive, "-C", extracted]);
  await symlink(
    path.join(projectRoot, "node_modules"),
    path.join(extracted, "package", "node_modules"),
    "dir",
  );
  run("node", [path.join(extracted, "package", "dist", "cli.js"), "--help"]);
  process.stdout.write("Package contents and CLI smoke test passed.\n");
} finally {
  await rm(temporaryDirectory, { force: true, recursive: true });
}
