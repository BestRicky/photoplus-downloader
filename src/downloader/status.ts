import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DownloadStatus {
  complete: number;
  discovered: number;
  downloadedBytes: number;
  downloading: number;
  expectedBytes: number;
  failed: number;
  total: number;
}

export interface VerificationIssue {
  path: string;
  reason: string;
}

export interface VerificationResult {
  issues: VerificationIssue[];
  total: number;
  verified: number;
}

interface StatusRow {
  complete: number;
  discovered: number;
  downloaded_bytes: number;
  downloading: number;
  expected_bytes: number;
  failed: number;
  total: number;
}

interface CompletedRow {
  final_path: string;
  sha256: string;
  size_bytes: number;
}

function openManifest(outputDirectory: string): DatabaseSync {
  const databasePath = path.join(
    path.resolve(outputDirectory),
    ".photoplus",
    "manifest.sqlite",
  );

  return new DatabaseSync(databasePath, { readOnly: true });
}

export async function readDownloadStatus(
  outputDirectory: string,
): Promise<DownloadStatus> {
  const database = openManifest(outputDirectory);

  try {
    const row = database
      .prepare(
        `
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'discovered' THEN 1 ELSE 0 END) AS discovered,
            SUM(CASE WHEN status = 'downloading' THEN 1 ELSE 0 END) AS downloading,
            SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS complete,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            COALESCE(SUM(expected_size_bytes), 0) AS expected_bytes,
            COALESCE(SUM(size_bytes), 0) AS downloaded_bytes
          FROM photos
        `,
      )
      .get() as unknown as StatusRow;

    return {
      complete: row.complete,
      discovered: row.discovered,
      downloadedBytes: row.downloaded_bytes,
      downloading: row.downloading,
      expectedBytes: row.expected_bytes,
      failed: row.failed,
      total: row.total,
    };
  } finally {
    database.close();
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");

  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }

  return hash.digest("hex");
}

export async function verifyDownload(
  outputDirectory: string,
  onProgress?: ((verified: number, total: number) => void) | undefined,
): Promise<VerificationResult> {
  const outputRoot = await realpath(path.resolve(outputDirectory));
  const database = openManifest(outputRoot);

  try {
    const rows = database
      .prepare(
        `
          SELECT final_path, sha256, size_bytes
          FROM photos
          WHERE status = 'complete'
          ORDER BY album_id, rank, photo_id
        `,
      )
      .all() as unknown as CompletedRow[];
    const issues: VerificationIssue[] = [];
    let verified = 0;

    for (const row of rows) {
      const candidate = path.resolve(outputRoot, row.final_path);
      const relative = path.relative(outputRoot, candidate);

      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        relative === ""
      ) {
        issues.push({
          path: row.final_path,
          reason: "path escapes output root",
        });
        continue;
      }

      try {
        const file = await lstat(candidate);

        if (!file.isFile() || file.isSymbolicLink()) {
          issues.push({ path: row.final_path, reason: "not a regular file" });
          continue;
        }

        const resolved = await realpath(candidate);
        const resolvedRelative = path.relative(outputRoot, resolved);

        if (
          resolvedRelative.startsWith("..") ||
          path.isAbsolute(resolvedRelative)
        ) {
          issues.push({
            path: row.final_path,
            reason: "symlinked parent escapes root",
          });
          continue;
        }

        if (file.size !== row.size_bytes) {
          issues.push({ path: row.final_path, reason: "byte length mismatch" });
          continue;
        }

        if ((await sha256File(candidate)) !== row.sha256) {
          issues.push({ path: row.final_path, reason: "SHA-256 mismatch" });
          continue;
        }

        verified += 1;
        onProgress?.(verified, rows.length);
      } catch (error) {
        issues.push({
          path: row.final_path,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { issues, total: rows.length, verified };
  } finally {
    database.close();
  }
}
