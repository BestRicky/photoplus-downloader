# PhotoPlus Downloader

An authorization-first TypeScript CLI for downloading original photos from a
public PhotoPlus live album and organizing them by capture date.

[中文说明](docs/README.zh-CN.md)

> [!IMPORTANT]
> A publicly viewable album is not permission to copy, archive, redistribute,
> or commercially use every photo. Use this tool only when the album owner,
> event organizer, photographer, and other applicable rightsholders have
> authorized automated bulk download of the originals.

This is an independent community project. It is not affiliated with or
endorsed by PhotoPlus. The MIT license covers this repository's code only; it
does not license photos, event metadata, PhotoPlus APIs, or trademarks.

## What it does

- Downloads `origin_img` originals, never thumbnails.
- Reads embedded `DateTimeOriginal`/`CreateDate` without shifting a camera's
  timezone-free wall-clock date.
- Falls back to the API EXIF timestamp in an explicit event timezone, then an
  album date, then `unknown-date`.
- Writes safe, deterministic paths and never trusts remote filenames as paths.
- Streams each file through a `.part` file, validates byte length and media
  magic, calculates SHA-256, and records resumable state in local SQLite.
- Keeps signed CDN URLs in memory only and strips them from logs and manifests.
- Defaults to one download at a time and rejects concurrency above three.

## Requirements

- Node.js 22.12 or newer
- pnpm 10

```bash
pnpm install
pnpm build
```

Inspect public metadata without downloading photos:

```bash
node dist/cli.js inspect 'https://live.photoplus.cn/live/pc/ACTIVITY_NO/#/live'
```

Download after confirming that your authorization covers every requested
original:

```bash
node dist/cli.js download ACTIVITY_NO \
  --acknowledge-rights \
  --output ./downloads/ACTIVITY_NO
```

For a first live check, `--limit 1` downloads one photo. Re-running without the
limit resumes the same output directory and skips completed files.

Check local progress without contacting PhotoPlus, then perform a full local
size/SHA-256 verification:

```bash
node dist/cli.js status --output ./downloads/ACTIVITY_NO
node dist/cli.js verify --output ./downloads/ACTIVITY_NO
```

`verify` reads every completed file and can take several minutes for a large
album.

## Output

```text
downloads/ACTIVITY_NO/
├── 2026-08-04/
│   └── Day 1__album-42/
│       └── 0001__pic-7001__IMG_0001.jpg
├── unknown-date/
└── .photoplus/
    ├── manifest.sqlite
    └── tmp/*.part
```

`.photoplus` contains local recovery and integrity data. It can include event
and photo identifiers, original filenames, EXIF dates, and hashes. Do not
publish it. Download directories, databases, manifests, logs, archives, and
environment files are excluded by `.gitignore`.

## Safety model

- `download` refuses to contact the site without `--acknowledge-rights`.
- No Cookie, account token, password, CAPTCHA, hidden-album, proxy rotation, or
  access-control bypass is supported.
- Metadata requests are restricted to `live.photoplus.cn`; originals are
  restricted to HTTPS on `pb.plusx.cn`; redirects are rejected.
- A CDN `401`/`403` triggers at most one in-memory URL refresh. Persistent
  access denial stops that photo instead of trying to evade the platform.
- Photo names are normalized and sanitized; generated paths are checked to
  remain inside the selected output root.

If the album owner can generate PhotoPlus's official packaged-download share
link, prefer that official workflow. This repository does not yet implement an
official-package adapter because no redacted protocol sample is available; it
does not guess the format.

## Unstable upstream interface

The public album adapter mirrors behavior visible in PhotoPlus's first-party
web client. It is not a documented public developer API and may change without
notice. See [docs/protocol.md](docs/protocol.md) for the deliberately narrow
compatibility contract.

## Development

```bash
pnpm format:check
pnpm check
pnpm test
pnpm build
```

Tests use synthetic metadata and images and must not contact a live album. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).
