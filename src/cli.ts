#!/usr/bin/env node

import path from "node:path";

import { Command, InvalidArgumentError } from "commander";

import { parseActivityReference } from "./domain/activity-reference.js";
import { downloadActivity } from "./downloader/index.js";
import { readDownloadStatus, verifyDownload } from "./downloader/status.js";
import { PhotoPlusClient } from "./sources/photoplus-client.js";

class CliUsageError extends Error {}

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
    const discovery = await new PhotoPlusClient().discover(activityNo);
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
        `  ${album.name} (album ${album.id}): ${album.photoCount} photos`,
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
    "Asia/Shanghai",
  )
  .option(
    "--limit <count>",
    "download only the first N photos",
    positiveInteger,
  )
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
      console.log(`Output: ${outputDirectory}`);
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort(
          new DOMException("Download interrupted", "AbortError"),
        );
      };
      process.once("SIGINT", interrupt);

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
  } else if (error instanceof DOMException && error.name === "AbortError") {
    console.error(error.message);
    process.exitCode = 130;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  }
}
