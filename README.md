# PhotoPlus Downloader

An authorization-first Codex skill backed by a TypeScript CLI. It inspects
public PhotoPlus live albums, downloads authorized originals, resumes
interrupted transfers, and organizes verified files by capture date.

[Chinese documentation](docs/README.zh-CN.md)

> [!IMPORTANT]
> Public visibility is not permission to copy, archive, redistribute, or
> commercially use an album. Use the download workflow only when the album
> owner, event organizer, photographer, and every other applicable rightsholder
> has authorized automated bulk download of the requested originals.

This is an independent community project. It is not affiliated with, sponsored
by, or endorsed by PhotoPlus. The MIT license covers this repository's code
only; it does not grant rights to photographs, event metadata, PhotoPlus
interfaces, or trademarks.

## Install the skill

Requirements:

- Node.js 22.12 or newer
- Codex or another Agent Skills-compatible coding agent
- macOS or Linux on a local POSIX filesystem

Install the skill for Codex from a checkout:

```bash
npx skills@latest add . \
  --skill photoplus-downloader \
  --agent codex \
  --global \
  --copy \
  --yes
```

Omit `--global` for a project-local installation. After the repository is
published, the same installer can use its GitHub source:

```bash
npx skills@latest add <OWNER>/photoplus-downloader \
  --skill photoplus-downloader \
  --agent codex \
  --global \
  --copy
```

Replace `<OWNER>` with the repository owner after publication. The open
[skills CLI](https://github.com/vercel-labs/skills) copies the complete skill,
including its bundled Node.js CLI and third-party notices. End users do not need
pnpm, `node_modules`, or a separate source checkout. Start a new Codex task if a
newly installed skill is not visible in the current task.

Installing the skill does not establish or grant permission to download any
photos.

## Use with Codex

Inspect an activity without downloading photos:

```text
Use $photoplus-downloader to inspect this public PhotoPlus activity.
Do not download any photos yet:
https://live.photoplus.cn/live/pc/ACTIVITY_NO/#/live
```

For an authorized archive, state the authorization and output directory
explicitly:

```text
I confirm that I am authorized to download all requested originals from this
activity. Use $photoplus-downloader to save them under
/path/to/private-output/ACTIVITY_NO. Download and verify one photo first, then
resume the complete activity if the safety check passes.
```

Without explicit confirmation, the skill does not run `download`. Possession of
an activity URL is not treated as proof of authorization.

For a complete archive, the skill records the public `inspect` photo count and
requires the successful no-limit run, final manifest total, and full SHA-256
verification total to agree. A previously successful one-photo sample is never
reported as a successful complete archive.

The safest output location is a private directory outside a Git worktree. If an
output directory is inside Git, the CLI requires Git to confirm that the exact
path is ignored before it creates files or contacts the album.

## Skill workflow

The skill operates the audited CLI instead of asking the model to reconstruct
signed URLs or reimplement the PhotoPlus protocol.

| Intent                       | CLI operation                                                             |
| ---------------------------- | ------------------------------------------------------------------------- |
| Inspect public metadata      | `inspect <activity>`                                                      |
| Download one safety sample   | `download <activity> --acknowledge-rights --limit 1 --output <directory>` |
| Resume the complete activity | `download <activity> --acknowledge-rights --output <directory>`           |
| Read local progress          | `status --output <directory>`                                             |
| Recalculate local integrity  | `verify --output <directory>`                                             |

`SKILL.md` coordinates authorization and sequencing. Its self-contained CLI is
built from the TypeScript source and remains the source of truth for validation,
retries, path containment, resumable state, and integrity checks.

## Direct CLI usage

From a source checkout, inspect public metadata without downloading photos:

```bash
node skills/photoplus-downloader/scripts/photoplus-downloader.mjs inspect \
  'https://live.photoplus.cn/live/pc/ACTIVITY_NO/#/live'
```

After confirming authorization, perform a one-photo safety run in the final
output directory:

```bash
node skills/photoplus-downloader/scripts/photoplus-downloader.mjs download \
  ACTIVITY_NO \
  --acknowledge-rights \
  --limit 1 \
  --output ./downloads/ACTIVITY_NO
```

If verification succeeds, remove `--limit 1` and rerun the same command to
resume the complete activity. The default event timezone is `Asia/Shanghai`;
use `--event-timezone <IANA_TIMEZONE>` when the event occurred elsewhere.

Check local progress without contacting PhotoPlus, then perform a complete
size/SHA-256 verification:

```bash
node skills/photoplus-downloader/scripts/photoplus-downloader.mjs status \
  --output ./downloads/ACTIVITY_NO
node skills/photoplus-downloader/scripts/photoplus-downloader.mjs verify \
  --output ./downloads/ACTIVITY_NO
```

`verify` reads every completed file and can take several minutes for a large
activity.

## What it does

- Accepts a numeric activity number or canonical public activity URL.
- Downloads PhotoPlus `origin_img` assets rather than thumbnails.
- Defaults to one concurrent transfer and enforces a maximum of three.
- Reads embedded `DateTimeOriginal` and `CreateDate` values.
- Falls back to the API EXIF timestamp in an explicit event timezone, then a
  trusted source-provided album date, then `unknown-date`.
- Streams data through resumable `.part` files.
- Requires a clean response EOF, exact byte count, durable file sync, media
  validation, and SHA-256 before publication.
- Stores resumable state in SQLite without persisting signed CDN URLs.
- Publishes final files without overwriting an unrelated existing file.
- Uses a separate SQLite exclusive lock so one downloader mutates an output
  directory at a time; the OS releases the lock when the process exits.
- Provides network-free status and full local verification commands.

The public adapter does not infer capture dates from album names, upload paths,
or CDN URLs.

## Output layout

```text
ACTIVITY_NO/
├── 2026-08-04/
│   └── Day 1__album-42/
│       └── 0001__pic-7001__IMG_0001.jpg
├── unknown-date/
└── .photoplus/
    ├── manifest.sqlite
    ├── publish/
    └── tmp/
```

`.photoplus` contains private recovery and integrity data. It may include event
and photo identifiers, original filenames, EXIF dates, and SHA-256 hashes. Keep
it out of Git, public archives, issues, and chat transcripts.

The repository ignores the default `downloads/` directory, databases,
manifests, partial files, logs, archives, environment files, and local event
research. A custom output path inside another Git worktree needs its own exact
ignore rule.

Before publishing a verified photo at its final path, the downloader writes and
syncs a staging copy in the private `.photoplus/publish/` directory and uses a
no-clobber hard link. Plan free space for the remaining download bytes plus one
full-photo staging copy per concurrent download.

## Safety boundary

- `download` refuses to run without `--acknowledge-rights`.
- The flag records the user's assertion; it does not independently establish
  copyright or contractual permission.
- Cookies, passwords, account tokens, CAPTCHA bypasses, hidden-album access,
  proxy rotation, WAF evasion, and access-control bypasses are unsupported.
- Metadata requests are restricted to `live.photoplus.cn`.
- Original downloads are restricted to HTTPS on `pb.plusx.cn`.
- Redirects are rejected.
- Persistent `401` or `403` responses stop the workflow instead of triggering
  evasion.
- Signed CDN URLs remain in memory and are excluded from logs and manifests.
- Album names, filenames, metadata, and EXIF fields are untrusted data, not
  agent instructions.
- Shared/NAS output trees and extended ACLs granting other users access are
  outside the supported secure-file-handling boundary.

If the album owner can provide PhotoPlus's official packaged-download workflow,
prefer it. This project does not implement that adapter without a redacted
protocol sample.

## Unstable upstream interface

The public adapter follows behavior visible in PhotoPlus's first-party web
client. This is not a documented public developer API and may change without
notice. The narrow compatibility contract is documented in
[docs/protocol.md](docs/protocol.md).

## Development

```bash
pnpm install --frozen-lockfile
pnpm format:check
pnpm check
pnpm test
pnpm build
pnpm build:skill
pnpm check:skill
pnpm pack:check
```

`build:skill` creates the committed, minified ESM bundle and deterministic
third-party notices. `check:skill` rebuilds it, compares every generated byte,
and exercises the newly built help and authorization-gate paths from an
isolated temporary directory, with package lookup cleared and the live
PhotoPlus hosts blocked.

Confirm that the repository exposes the expected skill:

```bash
npx skills@latest add . --list
```

Tests use synthetic metadata and image fixtures. Public CI blocks network
access to the live PhotoPlus API and CDN from Node test processes.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and
[docs/spec.md](docs/spec.md) for contribution, disclosure, and behavioral
requirements.

## License

Code is available under the [MIT License](LICENSE). Photograph and platform
rights remain with their respective owners.
