# Contributing

Run the local checks before opening a pull request:

```bash
pnpm format:check
pnpm check
pnpm test
pnpm build
```

Tests and examples must be synthetic or irreversibly redacted. They must not
contact `live.photoplus.cn` or `pb.plusx.cn`, contain a real activity/album/photo
identifier, embed a real signed URL, or include a participant's photo or full
EXIF record.

Keep the public adapter narrow and fail closed when upstream schemas, hosts,
counts, partial-content semantics, or access decisions differ from the known
contract. Do not submit access-control bypasses, credential collection, proxy
rotation, CAPTCHA/WAF evasion, or aggressive concurrency changes.

Dependency changes should include the lockfile and a review of the new
dependency's license, install scripts, network behavior, and maintenance risk.
