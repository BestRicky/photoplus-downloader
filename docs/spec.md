# Product specification

## Goal

Provide a public TypeScript CLI that an authorized user can use to download all
original photos from a public PhotoPlus live album and organize them into
capture-date folders without publishing event data or signed capabilities.

## Required behavior

1. Accept either a numeric activity reference or the canonical public HTTPS
   activity URL.
2. Refuse the download command before filesystem or network access unless the
   user explicitly acknowledges bulk-original-download rights.
3. Offer a metadata-only inspection command that reports album counts and
   estimated original bytes.
4. Download `origin_img` originals as streams with concurrency 1 by default and
   a hard maximum of 3.
5. Support `--limit N` as an authorization-preserving first-live-check control:
   it still requires the rights acknowledgement, downloads at most the first N
   discovered photos, and allows a later unlimited run to resume the same
   output directory. Limited discovery stops after enough metadata pages; an
   unlimited public-adapter run applies the documented local activity caps. A
   limit cannot exceed the same 100,000-photo per-run safety bound.
6. Resolve dates in this order: embedded `DateTimeOriginal`, embedded
   `CreateDate`, API EXIF timestamp in an explicit event timezone, a trusted
   `albumDate` explicitly supplied by the source, then `unknown-date`. The
   public adapter must not infer an album date from its name, upload time, or
   CDN path; absent embedded/API EXIF therefore resolves to `unknown-date`.
7. Generate deterministic, path-safe filenames under date and album folders;
   never overwrite a different existing file or follow a parent outside the
   output root.
8. Validate byte length and media magic, calculate SHA-256, and record local
   resumable state without storing a signed URL.
9. Skip completed materialized photos on a repeat run and retain `.part` state
   after an interruption. Resume only when the part is bound to the same
   activity/album/photo and source identity, and when a strict single-range
   `206 Content-Range` confirms the requested offset and complete length;
   otherwise restart the photo from byte zero. A full-size part is reusable
   only when SQLite durably records that its response reached a clean EOF and
   the file was synced; byte count by itself is not completion evidence.
10. Retry only transient/rate-limit source errors with a finite budget. Refresh
    a denied CDN capability once, then open an access-denied circuit rather than
    attempting evasion.
11. Provide offline status and full size/SHA-256 verification commands.

## Publication constraints

- Repository fixtures and CI are synthetic and never contact a real activity.
- The default `downloads/` directory, databases, manifests, logs, archives,
  environment files, owner share links, and local event research are excluded
  from Git. A custom in-worktree output directory must be explicitly ignored
  before download.
- The project provides no Cookie, token, password, CAPTCHA, hidden-album,
  proxy-rotation, or WAF-bypass support.
- The code license does not grant rights to photographs, event metadata,
  PhotoPlus interfaces, or trademarks.
- The official owner-generated package workflow is preferred, but no package
  adapter is implemented without a redacted protocol sample.
