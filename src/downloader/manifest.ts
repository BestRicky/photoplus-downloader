import { chmod } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CaptureDateSource } from "../domain/capture-date.js";
import type { PhotoDescriptor } from "../sources/photo-source.js";
import { prepareRegularDatabaseFile } from "./safe-output.js";

export interface ManifestPhoto {
  expectedSizeBytes: number;
  finalPath: string | undefined;
  partComplete: boolean;
  partExpectedSizeBytes: number | undefined;
  partSourceHash: string | undefined;
  sha256: string | undefined;
  sizeBytes: number;
  sourceHash: string;
  status: "complete" | "discovered" | "downloading" | "failed";
}

interface ManifestRow {
  expected_size_bytes: number;
  final_path: null | string;
  part_complete: number;
  part_expected_size_bytes: null | number;
  part_source_hash: null | string;
  sha256: null | string;
  size_bytes: number;
  source_hash: string;
  status: ManifestPhoto["status"];
}

const VERSION_ONE_COLUMNS = [
  "activity_no",
  "album_id",
  "photo_id",
  "album_picture_id",
  "album_name",
  "original_name",
  "rank",
  "api_exif_timestamp",
  "expected_size_bytes",
  "source_hash",
  "width",
  "height",
  "status",
  "final_path",
  "capture_date",
  "capture_source",
  "embedded_datetime_original",
  "embedded_create_date",
  "sha256",
  "size_bytes",
  "error",
  "updated_at",
] as const;
const VERSION_TWO_COLUMNS = [
  ...VERSION_ONE_COLUMNS,
  "part_source_hash",
  "part_expected_size_bytes",
] as const;
const VERSION_THREE_COLUMNS = [
  ...VERSION_TWO_COLUMNS,
  "part_complete",
] as const;

function assertManifestColumns(
  database: DatabaseSync,
  expectedColumns: readonly string[],
  version: string,
): void {
  const actual = new Set(
    (
      database
        .prepare("SELECT name FROM pragma_table_info('photos')")
        .all() as {
        name: string;
      }[]
    ).map((column) => column.name),
  );
  const missing = expectedColumns.filter((column) => !actual.has(column));

  if (missing.length > 0) {
    throw new Error(
      `Manifest schema version ${version} is missing required columns: ${missing.join(", ")}`,
    );
  }

  const primaryKey = (
    database
      .prepare("SELECT name, pk FROM pragma_table_info('photos')")
      .all() as {
      name: string;
      pk: number;
    }[]
  )
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  const table = database
    .prepare(
      "SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = 'photos' AND type = 'table'",
    )
    .get() as { strict: number } | undefined;
  const definition = database
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'photos'",
    )
    .get() as { sql: string } | undefined;
  const expectedPrimaryKey = ["activity_no", "album_id", "photo_id"];
  const statusConstraint =
    /CHECK\s*\(\s*status\s+IN\s*\(\s*'discovered'\s*,\s*'downloading'\s*,\s*'complete'\s*,\s*'failed'\s*\)\s*\)/iu;
  const partCompleteConstraint =
    /CHECK\s*\(\s*part_complete\s+IN\s*\(\s*0\s*,\s*1\s*\)\s*\)/iu;
  const requiresPartComplete = expectedColumns.includes("part_complete");

  if (
    table?.strict !== 1 ||
    primaryKey.join(",") !== expectedPrimaryKey.join(",") ||
    !definition?.sql ||
    !statusConstraint.test(definition.sql) ||
    (requiresPartComplete && !partCompleteConstraint.test(definition.sql))
  ) {
    throw new Error(
      `Manifest schema version ${version} is missing required table constraints`,
    );
  }
}

export class ManifestStore {
  readonly #database: DatabaseSync;

  private constructor(database: DatabaseSync) {
    this.#database = database;
  }

  static async open(managedDirectory: string): Promise<ManifestStore> {
    const databasePath = path.join(managedDirectory, "manifest.sqlite");
    await prepareRegularDatabaseFile(databasePath);
    const database = new DatabaseSync(databasePath);
    try {
      database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      database.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS photos (
        activity_no INTEGER NOT NULL,
        album_id INTEGER NOT NULL,
        photo_id INTEGER NOT NULL,
        album_picture_id INTEGER NOT NULL,
        album_name TEXT NOT NULL,
        original_name TEXT NOT NULL,
        rank INTEGER NOT NULL,
        api_exif_timestamp INTEGER,
        expected_size_bytes INTEGER NOT NULL,
        source_hash TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('discovered', 'downloading', 'complete', 'failed')),
        final_path TEXT,
        capture_date TEXT,
        capture_source TEXT,
        embedded_datetime_original TEXT,
        embedded_create_date TEXT,
        sha256 TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        part_source_hash TEXT,
        part_expected_size_bytes INTEGER,
        part_complete INTEGER NOT NULL DEFAULT 0 CHECK (part_complete IN (0, 1)),
        error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (activity_no, album_id, photo_id)
      ) STRICT;
      `);
      const schemaVersion = database
        .prepare("SELECT value FROM metadata WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;

      if (!schemaVersion) {
        database
          .prepare(
            "INSERT INTO metadata (key, value) VALUES ('schema_version', '3')",
          )
          .run();
      } else if (schemaVersion.value === "1") {
        assertManifestColumns(database, VERSION_ONE_COLUMNS, "1");
        database.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE photos ADD COLUMN part_source_hash TEXT;
        ALTER TABLE photos ADD COLUMN part_expected_size_bytes INTEGER;
        ALTER TABLE photos ADD COLUMN part_complete INTEGER NOT NULL DEFAULT 0 CHECK (part_complete IN (0, 1));
        UPDATE metadata SET value = '3' WHERE key = 'schema_version';
        COMMIT;
      `);
      } else if (schemaVersion.value === "2") {
        assertManifestColumns(database, VERSION_TWO_COLUMNS, "2");
        database.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE photos ADD COLUMN part_complete INTEGER NOT NULL DEFAULT 0 CHECK (part_complete IN (0, 1));
        UPDATE metadata SET value = '3' WHERE key = 'schema_version';
        COMMIT;
      `);
      } else if (schemaVersion.value !== "3") {
        throw new Error(
          `Unsupported manifest schema version: ${schemaVersion.value}`,
        );
      }

      assertManifestColumns(database, VERSION_THREE_COLUMNS, "3");

      await chmod(databasePath, 0o600);
      return new ManifestStore(database);
    } catch (error) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // No transaction was active.
      }
      database.close();
      throw error;
    }
  }

  close(): void {
    this.#database.close();
  }

  upsertDiscovered(activityNo: number, photo: PhotoDescriptor): void {
    this.#database
      .prepare(
        `
          INSERT INTO photos (
            activity_no, album_id, photo_id, album_picture_id, album_name,
            original_name, rank, api_exif_timestamp, expected_size_bytes,
            source_hash, width, height, status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'discovered', ?)
          ON CONFLICT (activity_no, album_id, photo_id) DO UPDATE SET
            status = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN 'discovered'
              ELSE photos.status
            END,
            final_path = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.final_path
            END,
            capture_date = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.capture_date
            END,
            capture_source = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.capture_source
            END,
            embedded_datetime_original = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.embedded_datetime_original
            END,
            embedded_create_date = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.embedded_create_date
            END,
            sha256 = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.sha256
            END,
            size_bytes = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN 0
              ELSE photos.size_bytes
            END,
            error = CASE
              WHEN photos.source_hash <> excluded.source_hash
                OR photos.expected_size_bytes <> excluded.expected_size_bytes
              THEN NULL
              ELSE photos.error
            END,
            album_picture_id = excluded.album_picture_id,
            album_name = excluded.album_name,
            original_name = excluded.original_name,
            api_exif_timestamp = excluded.api_exif_timestamp,
            expected_size_bytes = excluded.expected_size_bytes,
            source_hash = excluded.source_hash,
            width = excluded.width,
            height = excluded.height,
            updated_at = excluded.updated_at
        `,
      )
      .run(
        activityNo,
        photo.albumId,
        photo.id,
        photo.albumPictureId,
        photo.albumName,
        photo.name,
        photo.rank,
        photo.apiExifTimestampSeconds ?? null,
        photo.sizeBytes,
        photo.sourceHash,
        photo.width,
        photo.height,
        new Date().toISOString(),
      );
  }

  get(
    activityNo: number,
    albumId: number,
    photoId: number,
  ): ManifestPhoto | undefined {
    const row = this.#database
      .prepare(
        `
          SELECT final_path, sha256, size_bytes, status
            , expected_size_bytes, source_hash, part_source_hash,
              part_expected_size_bytes, part_complete
          FROM photos
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .get(activityNo, albumId, photoId) as ManifestRow | undefined;

    return row
      ? {
          expectedSizeBytes: row.expected_size_bytes,
          finalPath: row.final_path ?? undefined,
          partComplete: row.part_complete === 1,
          partExpectedSizeBytes: row.part_expected_size_bytes ?? undefined,
          partSourceHash: row.part_source_hash ?? undefined,
          sha256: row.sha256 ?? undefined,
          sizeBytes: row.size_bytes,
          sourceHash: row.source_hash,
          status: row.status,
        }
      : undefined;
  }

  bindPart(activityNo: number, photo: PhotoDescriptor): void {
    this.#database
      .prepare(
        `
          UPDATE photos SET
            status = 'downloading', error = NULL, part_source_hash = ?,
            part_expected_size_bytes = ?, part_complete = 0, updated_at = ?
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .run(
        photo.sourceHash,
        photo.sizeBytes,
        new Date().toISOString(),
        activityNo,
        photo.albumId,
        photo.id,
      );
  }

  clearPartBinding(activityNo: number, photo: PhotoDescriptor): void {
    this.#database
      .prepare(
        `
          UPDATE photos SET part_source_hash = NULL,
            part_expected_size_bytes = NULL, part_complete = 0, updated_at = ?
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .run(new Date().toISOString(), activityNo, photo.albumId, photo.id);
  }

  markPartComplete(activityNo: number, photo: PhotoDescriptor): void {
    const result = this.#database
      .prepare(
        `
          UPDATE photos SET part_complete = 1, updated_at = ?
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
            AND part_source_hash = ? AND part_expected_size_bytes = ?
        `,
      )
      .run(
        new Date().toISOString(),
        activityNo,
        photo.albumId,
        photo.id,
        photo.sourceHash,
        photo.sizeBytes,
      );

    if (result.changes !== 1) {
      throw new Error(`Unable to confirm managed part for photo ${photo.id}`);
    }
  }

  markFailed(activityNo: number, photo: PhotoDescriptor, error: string): void {
    this.#updateStatus(activityNo, photo, "failed", error);
  }

  markComplete(
    activityNo: number,
    photo: PhotoDescriptor,
    completion: {
      captureDate: string;
      captureSource: CaptureDateSource;
      createDate: string | undefined;
      dateTimeOriginal: string | undefined;
      finalPath: string;
      sha256: string;
      sizeBytes: number;
    },
  ): void {
    this.#database
      .prepare(
        `
          UPDATE photos SET
            status = 'complete', final_path = ?, capture_date = ?,
            capture_source = ?, embedded_datetime_original = ?,
            embedded_create_date = ?, sha256 = ?, size_bytes = ?, error = NULL,
            part_source_hash = NULL, part_expected_size_bytes = NULL,
            part_complete = 0,
            updated_at = ?
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .run(
        completion.finalPath,
        completion.captureDate,
        completion.captureSource,
        completion.dateTimeOriginal ?? null,
        completion.createDate ?? null,
        completion.sha256,
        completion.sizeBytes,
        new Date().toISOString(),
        activityNo,
        photo.albumId,
        photo.id,
      );
  }

  #updateStatus(
    activityNo: number,
    photo: PhotoDescriptor,
    status: "downloading" | "failed",
    error: null | string,
  ): void {
    this.#database
      .prepare(
        `
          UPDATE photos SET status = ?, error = ?, updated_at = ?
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .run(
        status,
        error,
        new Date().toISOString(),
        activityNo,
        photo.albumId,
        photo.id,
      );
  }
}
