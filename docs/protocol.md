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

Static pagination starts at page 1 and sends equal `count` and `size` values.
The adapter follows the first page's bounded page count, deduplicates by photo
ID, and fails closed if the unique count differs from the advertised total.

The first-party browser application adds a millisecond timestamp and an MD5
request digest calculated from sorted, JSON-serialized public parameters plus
public client material embedded in that same application. This is not a user
credential. The implementation is isolated in `PhotoPlusClient` because the
undocumented scheme may change at any time. Tests use a synthetic timestamp and
parameters; no live digest or signed original URL is committed.

`origin_img` is normalized relative to the PhotoPlus HTTPS origin and accepted
only when the result is HTTPS on the explicit CDN allowlist. Query and fragment
data never cross the `PhotoSource` seam into the manifest or CLI output.

The exact lifetime of API digests and CDN signatures is unknown. Each metadata
request is signed just in time. A CDN 401/403 discards the cached URL, refreshes
the containing album page once, and retries once. Persistent denial fails
closed; the project does not rotate proxies or attempt access-control bypasses.
