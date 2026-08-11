# Security policy

## Reporting a vulnerability

Use GitHub Private Vulnerability Reporting when it is enabled for the
repository. Do not open a public issue containing:

- cookies, account tokens, passwords, access codes, or official share links;
- signed PhotoPlus/CDN URLs or full request dumps;
- real photos, manifests, EXIF dumps, or event participant information.

If private reporting is unavailable, contact the maintainers privately before
sharing reproduction material.

## Supported security boundary

The project supports public, authorized albums only. Reports that improve URL
redaction, path containment, archive safety, integrity checks, dependency
security, or denial-of-service resistance are welcome.

The local-file threat model assumes a local POSIX filesystem whose output tree
is owned by the current OS user and has no extended ACL granting another user
access. Shared/NAS output trees and externally administered ACLs are outside
this boundary; use a private local directory and copy verified results
afterward. The downloader still rejects symlinks, unsafe ownership, and
group/world-writable replaceable ancestors that ordinary POSIX metadata can
detect.

The project will not add password/CAPTCHA bypass, hidden-album access, stolen
session reuse, proxy rotation, WAF evasion, or features intended to defeat a
platform access decision.
