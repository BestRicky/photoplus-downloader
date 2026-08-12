import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "esbuild";

const projectRoot = path.resolve(import.meta.dirname, "..");
const skillDirectory = path.join(projectRoot, "skills", "photoplus-downloader");
const committedScriptsDirectory = path.join(skillDirectory, "scripts");
const bundleName = "photoplus-downloader.mjs";
const generatedFiles = [
  bundleName,
  `${bundleName}.LEGAL.txt`,
  "THIRD_PARTY_NOTICES.txt",
];
const checkOnly = process.argv.slice(2).includes("--check");
const unsupportedArguments = process.argv
  .slice(2)
  .filter((argument) => argument !== "--check");

if (unsupportedArguments.length > 0) {
  throw new Error(`Unsupported arguments: ${unsupportedArguments.join(" ")}`);
}

async function fileExists(filePath) {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function findPackageRoot(inputPath) {
  let candidate = path.dirname(path.resolve(projectRoot, inputPath));
  const dependencyRoot = path.join(projectRoot, "node_modules");

  while (
    candidate === dependencyRoot ||
    candidate.startsWith(`${dependencyRoot}${path.sep}`)
  ) {
    const manifest = path.join(candidate, "package.json");

    if (await fileExists(manifest)) {
      const files = await readdir(candidate);

      if (
        files.some((name) =>
          /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/iu.test(name),
        )
      ) {
        return candidate;
      }
    }

    const parent = path.dirname(candidate);

    if (parent === candidate) {
      break;
    }

    candidate = parent;
  }

  throw new Error(`Unable to find a package manifest for ${inputPath}`);
}

async function createThirdPartyNotices(inputs) {
  const packageRoots = new Set();

  for (const inputPath of Object.keys(inputs)) {
    if (inputPath.includes(`node_modules${path.sep}`)) {
      packageRoots.add(await findPackageRoot(inputPath));
    }
  }

  const packages = [];

  for (const packageRoot of packageRoots) {
    const manifest = JSON.parse(
      await readFile(path.join(packageRoot, "package.json"), "utf8"),
    );
    const licenseFiles = (await readdir(packageRoot))
      .filter((name) =>
        /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/iu.test(name),
      )
      .sort(compareStrings);

    if (
      typeof manifest.name !== "string" ||
      typeof manifest.version !== "string" ||
      licenseFiles.length === 0
    ) {
      throw new Error(
        `Bundled dependency at ${packageRoot} is missing package or license metadata`,
      );
    }

    packages.push({
      license: manifest.license ?? "See included license text",
      licenseTexts: await Promise.all(
        licenseFiles.map(async (name) => ({
          name,
          text: (await readFile(path.join(packageRoot, name), "utf8"))
            .replace(/\r\n?/gu, "\n")
            .trim(),
        })),
      ),
      name: manifest.name,
      version: manifest.version,
    });
  }

  packages.sort((left, right) => compareStrings(left.name, right.name));

  const sections = packages.map((dependency) => {
    const texts = dependency.licenseTexts
      .map(({ name, text }) => `File: ${name}\n\n${text}`)
      .join("\n\n");

    return [
      "------------------------------------------------------------------------------",
      `${dependency.name}@${dependency.version}`,
      `Declared license: ${dependency.license}`,
      "------------------------------------------------------------------------------",
      texts,
    ].join("\n");
  });

  return [
    "PhotoPlus Downloader Skill - Third-Party Notices",
    "",
    "This file contains the license notices shipped with dependencies that are",
    "included in the bundled skill CLI. The project license does not alter these",
    "third-party terms.",
    "",
    ...sections,
    "",
  ].join("\n");
}

async function buildInto(outputDirectory) {
  const result = await build({
    absWorkingDir: projectRoot,
    banner: {
      js: 'import { createRequire as __skillCreateRequire } from "node:module"; const require = __skillCreateRequire(import.meta.url);',
    },
    bundle: true,
    entryPoints: ["src/cli.ts"],
    format: "esm",
    legalComments: "external",
    metafile: true,
    minify: true,
    outfile: path.join(outputDirectory, bundleName),
    platform: "node",
    sourcemap: false,
    target: "node22.12",
  });

  const bundlePath = path.join(outputDirectory, bundleName);
  const bundledSource = await readFile(bundlePath, "utf8");
  const privateUploadPrompt =
    "Please create an issue at https://github.com/MikeKovarik/exifr with this file";

  if (!bundledSource.includes(privateUploadPrompt)) {
    throw new Error(
      "The expected exifr privacy prompt changed; review the warning filter before publishing the skill bundle",
    );
  }

  await writeFile(
    bundlePath,
    bundledSource
      .replaceAll(
        privateUploadPrompt,
        "PhotoPlus Downloader suppressed an upstream prompt to share this private file",
      )
      .replace(/[ \t]+$/gmu, ""),
    "utf8",
  );

  await writeFile(
    path.join(outputDirectory, "THIRD_PARTY_NOTICES.txt"),
    await createThirdPartyNotices(result.metafile.inputs),
    "utf8",
  );
  await chmod(path.join(outputDirectory, bundleName), 0o755);
}

async function assertGeneratedFilesMatch(actualDirectory, expectedDirectory) {
  for (const name of generatedFiles) {
    const [actual, expected] = await Promise.all([
      readFile(path.join(actualDirectory, name)),
      readFile(path.join(expectedDirectory, name)),
    ]);

    if (!actual.equals(expected)) {
      throw new Error(
        `${path.relative(projectRoot, path.join(expectedDirectory, name))} is stale. Run pnpm build:skill.`,
      );
    }
  }

  const bundleStats = await stat(path.join(expectedDirectory, bundleName));

  if ((bundleStats.mode & 0o111) === 0) {
    throw new Error(`${bundleName} must be executable`);
  }

  const [projectLicense, skillLicense] = await Promise.all([
    readFile(path.join(projectRoot, "LICENSE")),
    readFile(path.join(skillDirectory, "LICENSE")),
  ]);

  if (!projectLicense.equals(skillLicense)) {
    throw new Error(
      "skills/photoplus-downloader/LICENSE must match the project license",
    );
  }
}

function smokeTest(bundlePath, workingDirectory) {
  const environment = {
    ...process.env,
    NODE_OPTIONS: `--import=${path.join(projectRoot, "scripts", "ensure-offline-tests.mjs")}`,
    NODE_PATH: "",
  };
  delete environment.INIT_CWD;
  delete environment.PWD;
  delete environment.npm_config_prefix;
  delete environment.NODE_PATH;
  const help = spawnSync(process.execPath, [bundlePath, "--help"], {
    cwd: workingDirectory,
    encoding: "utf8",
    env: environment,
  });

  if (
    help.status !== 0 ||
    !help.stdout.includes("photoplus-downloader") ||
    !help.stdout.includes("download") ||
    !help.stdout.includes("verify")
  ) {
    throw new Error(
      `Bundled skill CLI help smoke test failed:\n${help.stdout}${help.stderr}`,
    );
  }

  const authorizationGate = spawnSync(
    process.execPath,
    [
      bundlePath,
      "download",
      "123456",
      "--output",
      path.join(tmpdir(), "photoplus-skill-authorization-gate"),
    ],
    { cwd: workingDirectory, encoding: "utf8", env: environment },
  );

  if (
    authorizationGate.status !== 2 ||
    !authorizationGate.stderr.includes("Refusing network access")
  ) {
    throw new Error(
      `Bundled skill CLI authorization smoke test failed:\n${authorizationGate.stdout}${authorizationGate.stderr}`,
    );
  }
}

if (checkOnly) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "photoplus-skill-build-"),
  );

  try {
    await buildInto(temporaryDirectory);
    await assertGeneratedFilesMatch(
      temporaryDirectory,
      committedScriptsDirectory,
    );
    smokeTest(path.join(temporaryDirectory, bundleName), temporaryDirectory);
    process.stdout.write(
      "Skill bundle is reproducible and runnable offline.\n",
    );
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
} else {
  await buildInto(committedScriptsDirectory);
  smokeTest(path.join(committedScriptsDirectory, bundleName), skillDirectory);
  process.stdout.write("Built the self-contained skill CLI.\n");
}
