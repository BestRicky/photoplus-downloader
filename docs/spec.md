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
5. Resolve dates in this order: embedded `DateTimeOriginal`, embedded
   `CreateDate`, API EXIF timestamp in an explicit event timezone, known album
   date, then `unknown-date`.
6. Generate deterministic, path-safe filenames under date and album folders;
   never overwrite a different existing file or follow a parent outside the
   output root.
7. Validate byte length and media magic, calculate SHA-256, and record local
   resumable state without storing a signed URL.
8. Skip completed materialized photos on a repeat run, resume a confirmed
   partial response, and retain `.part` state after an interruption.
9. Retry only transient/rate-limit source errors with a finite budget. Refresh
   a denied CDN capability once, then open an access-denied circuit rather than
   attempting evasion.
10. Provide offline status and full size/SHA-256 verification commands.

## Publication constraints

- Repository fixtures and CI are synthetic and never contact a real activity.
- Downloads, databases, manifests, logs, archives, environment files, owner
  share links, and local event research are excluded from Git.
- The project provides no Cookie, token, password, CAPTCHA, hidden-album,
  proxy-rotation, or WAF-bypass support.
- The code license does not grant rights to photographs, event metadata,
  PhotoPlus interfaces, or trademarks.
- The official owner-generated package workflow is preferred, but no package
  adapter is implemented without a redacted protocol sample.
