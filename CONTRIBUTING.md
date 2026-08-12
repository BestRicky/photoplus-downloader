# Contributing

Run the local checks before opening a pull request:

```bash
pnpm format:check
pnpm check
pnpm test
pnpm build
pnpm check:skill
pnpm pack:check
```

When TypeScript source or production dependencies change, run
`pnpm build:skill` first and commit the regenerated skill CLI and third-party
notices. `check:skill` must pass without modifying them.

Tests and examples must be synthetic or irreversibly redacted. They must not
contact `live.photoplus.cn` or `pb.plusx.cn`, contain a real activity/album/photo
identifier, embed a real signed URL, or include a participant's photo or full
EXIF record.

CI preloads `scripts/ensure-offline-tests.mjs` through `NODE_OPTIONS`. The gate
blocks both PhotoPlus hosts through `fetch`, Node HTTP(S), and DNS in the main
test process and inherited workers. Do not disable or bypass it in a public CI
job; keep live integration checks outside public automation.

Keep the public adapter narrow and fail closed when upstream schemas, hosts,
counts, partial-content semantics, or access decisions differ from the known
contract. Do not submit access-control bypasses, credential collection, proxy
rotation, CAPTCHA/WAF evasion, or aggressive concurrency changes.

Dependency changes should include the lockfile and a review of the new
dependency's license, install scripts, network behavior, and maintenance risk.
