import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CaptureDateSource } from "../domain/capture-date.js";
import type { PhotoDescriptor } from "../sources/photo-source.js";

export interface ManifestPhoto {
  finalPath: string | undefined;
  sha256: string | undefined;
  sizeBytes: number;
  status: "complete" | "discovered" | "downloading" | "failed";
}

interface ManifestRow {
  final_path: null | string;
  sha256: null | string;
  size_bytes: number;
  status: ManifestPhoto["status"];
}

export class ManifestStore {
  readonly #database: DatabaseSync;

  private constructor(database: DatabaseSync) {
    this.#database = database;
  }

  static async open(outputRoot: string): Promise<ManifestStore> {
    const managedDirectory = path.join(outputRoot, ".photoplus");
    await mkdir(managedDirectory, { mode: 0o700, recursive: true });
    await chmod(managedDirectory, 0o700);
    const databasePath = path.join(managedDirectory, "manifest.sqlite");
    const database = new DatabaseSync(databasePath);
    database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    database.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO metadata (key, value) VALUES ('schema_version', '1');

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
        error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (activity_no, album_id, photo_id)
      ) STRICT;
    `);
    await chmod(databasePath, 0o600);
    return new ManifestStore(database);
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
        photo.hash,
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
          FROM photos
          WHERE activity_no = ? AND album_id = ? AND photo_id = ?
        `,
      )
      .get(activityNo, albumId, photoId) as ManifestRow | undefined;

    return row
      ? {
          finalPath: row.final_path ?? undefined,
          sha256: row.sha256 ?? undefined,
          sizeBytes: row.size_bytes,
          status: row.status,
        }
      : undefined;
  }

  markDownloading(activityNo: number, photo: PhotoDescriptor): void {
    this.#updateStatus(activityNo, photo, "downloading", null);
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
