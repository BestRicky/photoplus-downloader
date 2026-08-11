import { DatabaseSync } from "node:sqlite";

import { sha256Handle } from "./integrity.js";
import {
  inspectSafeOutput,
  openExistingRegularReadOnlyFile,
  resolveContainedExistingFile,
} from "./safe-output.js";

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

async function openManifest(outputDirectory: string): Promise<{
  database: DatabaseSync;
  outputRoot: string;
}> {
  const { databasePath, outputRoot } = await inspectSafeOutput(outputDirectory);

  return {
    database: new DatabaseSync(databasePath, { readOnly: true }),
    outputRoot,
  };
}

export async function readDownloadStatus(
  outputDirectory: string,
): Promise<DownloadStatus> {
  const { database } = await openManifest(outputDirectory);

  try {
    const row = database
      .prepare(
        `
          SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'discovered' THEN 1 ELSE 0 END), 0) AS discovered,
            COALESCE(SUM(CASE WHEN status = 'downloading' THEN 1 ELSE 0 END), 0) AS downloading,
            COALESCE(SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END), 0) AS complete,
            COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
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

export async function verifyDownload(
  outputDirectory: string,
  onProgress?: ((verified: number, total: number) => void) | undefined,
): Promise<VerificationResult> {
  const { database, outputRoot } = await openManifest(outputDirectory);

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
      try {
        const candidate = await resolveContainedExistingFile(
          outputRoot,
          row.final_path,
        );
        const handle = await openExistingRegularReadOnlyFile(candidate);

        try {
          const file = await handle.stat();

          if (file.size !== row.size_bytes) {
            issues.push({
              path: row.final_path,
              reason: "byte length mismatch",
            });
            continue;
          }

          if ((await sha256Handle(handle, file.size)) !== row.sha256) {
            issues.push({ path: row.final_path, reason: "SHA-256 mismatch" });
            continue;
          }

          verified += 1;
          onProgress?.(verified, rows.length);
        } finally {
          await handle.close();
        }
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
