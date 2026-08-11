import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { ManifestStore } from "../src/downloader/manifest.js";
import { prepareSafeOutput } from "../src/downloader/safe-output.js";
import { readDownloadStatus } from "../src/downloader/status.js";
import { useTemporaryDirectory } from "./support/temporary-directory.js";

const VERSION_ONE_PHOTOS_SCHEMA = `
  CREATE TABLE photos (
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
`;
const VERSION_TWO_PHOTOS_SCHEMA = VERSION_ONE_PHOTOS_SCHEMA.replace(
  "    error TEXT,",
  `    part_source_hash TEXT,
    part_expected_size_bytes INTEGER,
    error TEXT,`,
);

describe("ManifestStore", () => {
  it("reports zeroes for a new empty manifest", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const manifest = await ManifestStore.open(layout.managedDirectory);
    manifest.close();

    await expect(readDownloadStatus(outputDirectory)).resolves.toEqual({
      complete: 0,
      discovered: 0,
      downloadedBytes: 0,
      downloading: 0,
      expectedBytes: 0,
      failed: 0,
      total: 0,
    });
  });

  it("migrates a version 1 manifest to confirmed resumable parts", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const databasePath = path.join(layout.managedDirectory, "manifest.sqlite");
    const versionOne = new DatabaseSync(databasePath);
    versionOne.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      INSERT INTO metadata (key, value) VALUES ('schema_version', '1');
      ${VERSION_ONE_PHOTOS_SCHEMA}
    `);
    versionOne.close();

    const manifest = await ManifestStore.open(layout.managedDirectory);
    manifest.close();

    const migrated = new DatabaseSync(databasePath, { readOnly: true });
    const schemaVersion = migrated
      .prepare("SELECT value FROM metadata WHERE key = 'schema_version'")
      .get() as { value: string };
    const columns = migrated
      .prepare("SELECT name FROM pragma_table_info('photos')")
      .all() as { name: string }[];
    migrated.close();

    expect(schemaVersion.value).toBe("3");
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "part_source_hash",
        "part_expected_size_bytes",
        "part_complete",
      ]),
    );
  });

  it("migrates a version 2 manifest to persistent part confirmation", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const databasePath = path.join(layout.managedDirectory, "manifest.sqlite");
    const versionTwo = new DatabaseSync(databasePath);
    versionTwo.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      INSERT INTO metadata (key, value) VALUES ('schema_version', '2');
      ${VERSION_TWO_PHOTOS_SCHEMA}
    `);
    versionTwo.close();

    const manifest = await ManifestStore.open(layout.managedDirectory);
    manifest.close();

    const migrated = new DatabaseSync(databasePath, { readOnly: true });
    const schemaVersion = migrated
      .prepare("SELECT value FROM metadata WHERE key = 'schema_version'")
      .get() as { value: string };
    const partComplete = migrated
      .prepare(
        "SELECT dflt_value, \"notnull\" AS is_not_null FROM pragma_table_info('photos') WHERE name = 'part_complete'",
      )
      .get() as { dflt_value: string; is_not_null: number };
    migrated.close();

    expect(schemaVersion.value).toBe("3");
    expect(partComplete).toEqual({ dflt_value: "0", is_not_null: 1 });
  });

  it("leaves a constraint-deficient version 1 manifest unmigrated", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const layout = await prepareSafeOutput(outputDirectory);
    const databasePath = path.join(layout.managedDirectory, "manifest.sqlite");
    const corrupt = new DatabaseSync(databasePath);
    const invalidPhotosSchema = VERSION_ONE_PHOTOS_SCHEMA.replace(
      /,\s*PRIMARY KEY \(activity_no, album_id, photo_id\)/u,
      "",
    );
    corrupt.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      INSERT INTO metadata (key, value) VALUES ('schema_version', '1');
      ${invalidPhotosSchema}
    `);
    corrupt.close();

    await expect(ManifestStore.open(layout.managedDirectory)).rejects.toThrow(
      /missing required table constraints/iu,
    );

    const unchanged = new DatabaseSync(databasePath, { readOnly: true });
    const version = unchanged
      .prepare("SELECT value FROM metadata WHERE key = 'schema_version'")
      .get() as { value: string };
    unchanged.close();
    expect(version.value).toBe("1");
  });
});
