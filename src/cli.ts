#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { Command, InvalidArgumentError } from "commander";

import { parseActivityReference } from "./domain/activity-reference.js";
import { downloadActivity } from "./downloader/index.js";
import { readDownloadStatus, verifyDownload } from "./downloader/status.js";
import { PhotoPlusClient } from "./sources/photoplus-client.js";
import { retrySourceOperation } from "./sources/source-retry.js";

class CliUsageError extends Error {}

class CliSignalError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "CliSignalError";
    this.exitCode = exitCode;
  }
}

const GIT_REPOSITORY_CONTEXT_VARIABLES = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_GLOB_PATHSPECS",
  "GIT_GRAFT_FILE",
  "GIT_ICASE_PATHSPECS",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
] as const;

function gitProbeEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };

  for (const variable of GIT_REPOSITORY_CONTEXT_VARIABLES) {
    delete environment[variable];
  }

  for (const variable of Object.keys(environment)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(variable)) {
      delete environment[variable];
    }
  }

  return environment;
}

function assertGitIgnoredOutput(outputDirectory: string): void {
  const findExistingAncestor = (candidate: string): string => {
    let probe = candidate;

    while (!existsSync(probe)) {
      const parent = path.dirname(probe);

      if (parent === probe) {
        return probe;
      }

      probe = parent;
    }

    return probe;
  };
  const hasGitMarker = (candidate: string): boolean => {
    let probe = candidate;

    while (true) {
      if (existsSync(path.join(probe, ".git"))) {
        return true;
      }

      const parent = path.dirname(probe);

      if (parent === probe) {
        return false;
      }

      probe = parent;
    }
  };
  const physicalOutput = (() => {
    const ancestor = findExistingAncestor(outputDirectory);
    const suffix = path.relative(ancestor, outputDirectory);
    return path.resolve(realpathSync(ancestor), suffix);
  })();
  const candidates = [
    {
      path: outputDirectory,
      probe: findExistingAncestor(path.dirname(outputDirectory)),
    },
    {
      path: physicalOutput,
      probe: findExistingAncestor(physicalOutput),
    },
  ];
  const environment = gitProbeEnvironment();

  for (const candidate of candidates) {
    const repository = spawnSync(
      "git",
      ["-C", candidate.probe, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", env: environment },
    );

    if (repository.error || repository.status !== 0) {
      if (hasGitMarker(candidate.probe)) {
        throw new CliUsageError(
          "Unable to verify that the output directory is safely ignored by Git.",
        );
      }

      continue;
    }

    const repositoryRoot = path.resolve(repository.stdout.trim());
    const relative = path.relative(repositoryRoot, candidate.path);

    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      continue;
    }

    const ignored = spawnSync(
      "git",
      ["-C", repositoryRoot, "check-ignore", "--quiet", "--", relative],
      { encoding: "utf8", env: environment },
    );

    if (ignored.error || (ignored.status !== 0 && ignored.status !== 1)) {
      throw new CliUsageError(
        "Unable to verify that the output directory is safely ignored by Git.",
      );
    }

    if (ignored.status === 1) {
      throw new CliUsageError(
        "Refusing an output directory inside a Git repository unless Git ignores it. Add the directory to .gitignore or choose the default downloads/ path.",
      );
    }
  }
}

function terminalText(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .slice(0, 200);
}

function positiveInteger(value: string): number {
  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError("expected a positive integer");
  }

  return parsed;
}

function concurrency(value: string): number {
  const parsed = positiveInteger(value);

  if (parsed > 3) {
    throw new InvalidArgumentError("maximum supported concurrency is 3");
  }

  return parsed;
}

function downloadLimit(value: string): number {
  const parsed = positiveInteger(value);

  if (parsed > 100_000) {
    throw new InvalidArgumentError("maximum supported limit is 100000");
  }

  return parsed;
}

function eventTimeZone(value: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return value;
  } catch {
    throw new InvalidArgumentError("expected a valid IANA timezone");
  }
}

function formatBytes(value: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let amount = value;
  let index = 0;

  while (amount >= 1_024 && index < units.length - 1) {
    amount /= 1_024;
    index += 1;
  }

  return `${amount.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

const program = new Command();

program
  .name("photoplus-downloader")
  .description(
    "Download authorized PhotoPlus originals and organize them by capture date.",
  )
  .version("0.1.0")
  .showHelpAfterError();

program
  .command("inspect")
  .description("Inspect public album metadata without downloading photos")
  .argument("<activity>", "activity number or public PhotoPlus activity URL")
  .option("--json", "print machine-readable JSON")
  .action(async (activity: string, options: { json?: boolean }) => {
    const activityNo = parseActivityReference(activity);
    const source = new PhotoPlusClient();
    const discovery = await retrySourceOperation(
      () => source.discover(activityNo),
      { notBefore: 0 },
    );
    const summary = {
      activityNo,
      albums: discovery.albums,
      estimatedBytes: discovery.photos.reduce(
        (sum, photo) => sum + photo.sizeBytes,
        0,
      ),
      photos: discovery.photos.length,
    };

    if (options.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log(`Activity ${activityNo}`);
    for (const album of summary.albums) {
      console.log(
        `  ${terminalText(album.name)} (album ${album.id}): ${album.photoCount} photos`,
      );
    }
    console.log(
      `Total: ${summary.photos} originals, approximately ${formatBytes(summary.estimatedBytes)}`,
    );
  });

program
  .command("download")
  .description("Download authorized originals with resumable local state")
  .argument("<activity>", "activity number or public PhotoPlus activity URL")
  .option(
    "--acknowledge-rights",
    "confirm authorization for automated bulk original download",
  )
  .option(
    "-c, --concurrency <count>",
    "parallel downloads (1-3)",
    concurrency,
    1,
  )
  .option(
    "--event-timezone <iana>",
    "timezone for API timestamps",
    eventTimeZone,
    "Asia/Shanghai",
  )
  .option("--limit <count>", "download only the first N photos", downloadLimit)
  .option("-o, --output <directory>", "output directory")
  .action(
    async (
      activity: string,
      options: {
        acknowledgeRights?: boolean;
        concurrency: number;
        eventTimezone: string;
        limit?: number;
        output?: string;
      },
    ) => {
      if (!options.acknowledgeRights) {
        throw new CliUsageError(
          "Refusing network access: pass --acknowledge-rights only after confirming authorization for all originals.",
        );
      }

      const activityNo = parseActivityReference(activity);
      const outputDirectory = path.resolve(
        options.output ?? path.join("downloads", String(activityNo)),
      );
      assertGitIgnoredOutput(outputDirectory);
      console.log(`Output: ${outputDirectory}`);
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort(new CliSignalError("Download interrupted", 130));
      };
      const terminate = () => {
        controller.abort(
          new CliSignalError("Download terminated by SIGTERM", 143),
        );
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);

      try {
        const result = await downloadActivity(
          {
            acknowledgeRights: true,
            activityNo,
            concurrency: options.concurrency,
            eventTimeZone: options.eventTimezone,
            limit: options.limit,
            onProgress: ({ completed, photoId, status, total }) => {
              console.log(`[${completed}/${total}] ${status} photo ${photoId}`);
            },
            outputDirectory,
            signal: controller.signal,
          },
          { source: new PhotoPlusClient() },
        );

        console.log(
          `Completed: ${result.downloaded} downloaded, ${result.skipped} skipped, ${result.failed} failed; ${formatBytes(result.bytesDownloaded)} transferred.`,
        );

        if (result.failed > 0) {
          process.exitCode = 3;
        }
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      }
    },
  );

program
  .command("status")
  .description("Show resumable manifest status without contacting PhotoPlus")
  .requiredOption("-o, --output <directory>", "download output directory")
  .option("--json", "print machine-readable JSON")
  .action(async (options: { json?: boolean; output: string }) => {
    const status = await readDownloadStatus(path.resolve(options.output));

    if (options.json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    console.log(
      `Manifest: ${status.complete}/${status.total} complete, ${status.downloading} interrupted, ${status.failed} failed, ${status.discovered} pending`,
    );
    console.log(
      `Bytes: ${formatBytes(status.downloadedBytes)} complete of ${formatBytes(status.expectedBytes)} discovered`,
    );
  });

program
  .command("verify")
  .description("Recalculate size and SHA-256 for every completed file")
  .requiredOption("-o, --output <directory>", "download output directory")
  .action(async (options: { output: string }) => {
    const result = await verifyDownload(
      path.resolve(options.output),
      (verified, total) => {
        if (verified === total || verified % 50 === 0) {
          console.log(`Verified ${verified}/${total}`);
        }
      },
    );

    for (const issue of result.issues) {
      console.error(`${issue.path}: ${issue.reason}`);
    }

    console.log(
      `Verification: ${result.verified}/${result.total} files passed; ${result.issues.length} issues.`,
    );

    if (result.issues.length > 0) {
      process.exitCode = 5;
    }
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CliUsageError) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof CliSignalError) {
    console.error(error.message);
    process.exitCode = error.exitCode;
  } else if (error instanceof DOMException && error.name === "AbortError") {
    console.error(error.message);
    process.exitCode = 130;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  }
}
