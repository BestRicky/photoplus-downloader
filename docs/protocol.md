# Narrow PhotoPlus compatibility contract

This document intentionally uses synthetic identifiers and contains no signed
URL, user credential, access code, real manifest, or event-specific fixture.

The public web client currently reads:

```text
GET https://live.photoplus.cn/album/albums
GET https://live.photoplus.cn/album/one
```

The first response is schema-picked to album ID, name, photo count, sort mode,
and watermark flag. The second is schema-picked to stable picture identifiers,
original filename, API EXIF timestamp, dimensions, byte size, source hash, and
the ephemeral `origin_img` capability.

Each successful metadata response has an 8 MiB hard body limit. A declared
`Content-Length` is checked before reading, and streamed bytes are counted so
the same limit applies when that header is absent or inaccurate. Schema bounds
also limit the album list to 1,000 entries, an album page to 200 pictures, names
to 1,024 characters, source hashes to 256 characters, signed origin URLs to
8,192 characters, and numeric timestamp strings to 16 characters. Reaching the
1,000-album public-client boundary fails closed because the list may be
truncated.

Static pagination starts at page 1 and sends equal `count` and `size` values.
The first response's finite `pageTotal` is the bound: the adapter requests each
page from 1 through that value at most once and does not chase a dynamically
growing tail. It deduplicates by photo ID and fails closed if the unique count
differs from either the album count or the first page's advertised total. The
cross-album identity key is `(album ID, photo ID)`, so a reused numeric photo ID
in another album is not silently dropped.

Before an unlimited discovery requests any album page, the adapter applies
conservative local caps: at most 500 albums, 50,000 photos in one album, and
100,000 photos in one activity. Larger unlimited activities fail closed and
should use the owner's official package workflow; server-provided safe integers
alone are not request bounds. A `--limit N` discovery may stop after the pages
needed to return the first N unique photos, so a small authorization-preserving
live check does not enumerate the complete activity first. `N` itself is capped
at 100,000, and every discovery has a hard 1,000-page request budget, so empty
or duplicate pages cannot make the limited path chase a server-provided
safe-integer tail.

The first-party browser application adds a millisecond timestamp and an MD5
request digest calculated from sorted, JSON-serialized public parameters plus
public client material embedded in that same application. This is not a user
credential. The implementation is isolated in `PhotoPlusClient` because the
undocumented scheme may change at any time. Tests use a synthetic timestamp and
parameters; no live digest or signed original URL is committed.

`origin_img` is normalized relative to the PhotoPlus HTTPS origin and accepted
only when the result is HTTPS on the explicit CDN allowlist. Query and fragment
data never cross the `PhotoSource` seam into the manifest or CLI output.
Metadata and original requests use manual redirect handling: every `3xx` body
is cancelled and the response fails closed as a non-retryable contract error;
the adapter never follows a redirect or reclassifies it as a transport retry.

The public adapter supplies the API EXIF timestamp but does not infer an
`albumDate` from an album name, upload time, or CDN path. The album-date fallback
is used only when a source adapter explicitly supplies a trusted value. If the
downloaded file has no usable EXIF and the API EXIF timestamp is absent or
invalid, classification falls through to `unknown-date`.

A resumable part is bound to its activity, album, photo, and discovered source
identity. A changed source identity invalidates the part. A range continuation
is accepted only as a single `206` response whose parseable `Content-Range`
starts at the requested local offset, ends at `total - 1`, and reports the same
complete length as discovery; its `Content-Length` and consumed body length must
both match that range. A `200` response restarts from byte zero, and any declared
or consumed length must match the discovered descriptor. Invalid response bodies
are cancelled, and bytes written by that invalid response are rolled back to
the offset that preceded it. If the source cannot provide enough identity to
establish continuity, the safe behavior is a full restart rather than mixing
representations.

Byte count alone does not prove that a response completed. SQLite keeps a
separate durable completion bit for each bound part. The downloader sets it
only after the response body reaches a clean EOF, the exact final size is
confirmed, and the part file is synced. A full-size part without that marker is
discarded on restart; a transient error after writing the last expected byte is
rolled back to the offset that preceded that response. A confirmed part may be
reused after a later failure in EXIF parsing, path planning, or publication.

After size, media-magic, and SHA-256 verification, materialization first writes
and syncs a staging file in a private managed directory on the output
filesystem. A no-clobber hard link publishes it at the final path. Either side
of the link/unlink crash window is reconciled by inode and SHA-256 on restart;
an incomplete staging file is never exposed under the final filename.

The exact lifetime of API digests and CDN signatures is unknown. Each metadata
request is signed just in time. A CDN 401/403 discards the cached URL, refreshes
the containing album page once, and retries once. Persistent denial fails
closed; the project does not rotate proxies or attempt access-control bypasses.
An original-response contract mismatch also opens a session-wide circuit so a
schema change or WAF response cannot trigger the same invalid request for every
remaining photo.
