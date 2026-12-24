# Contributing

Thank you for helping. The most useful contributions now are reports from real accounts: which provider you used, what `buildhop doctor` and `buildhop build` printed, and what the site of the provider showed. Output is filtered, but read it before you post it.

## Set up

```sh
npm ci
npm test
npm run lint && npm run typecheck && npm run format:check && npm run docs:check
```

You need Node.js 22.12 or later. Tests use no network and no real account. Install scripts of dependencies are disabled in `.npmrc`.

- Write the test first. Fix a bug by adding a test that shows it.
- `src/core` is pure: no I/O, no clock, no imports from other folders. The linter enforces it.
- Use [Conventional Commits](https://www.conventionalcommits.org), small and atomic.
- Never put real tokens in tests, fixtures or logs.

[docs/architecture.md](docs/architecture.md) explains how the parts fit together.

## Update a limit

Free plans change often. Edit the entry in `providers.json`, set `source` to the official page and `verifiedAt` to today, then run `npm run docs:quotas`. Do not use blogs or memory as a source.

## Add a provider

A service qualifies if it has a recurring free plan with hosted macOS machines, an official API to start builds, and terms that allow this use. Trials do not qualify.

1. **Read the official documentation** for the API, the limits and the terms. Do not guess endpoints.
2. **`providers.json`**: add the limits, the cost and the overage risk, each with its source and date.
3. **`src/providers/catalog.ts`**: add the id to `PROVIDER_IDS`. TypeScript now points at most of the places that need the new id: credentials, factories and questions for `init`.
4. **`src/app/config.ts`**: add the settings. Validate everything that ends up in a URL.
5. **`src/providers/<id>.ts`**: extend `BaseAdapter`.
   - `getQuota` uses the API if it reports usage. Otherwise add up past builds, or use `ledgerQuota`.
   - `trigger` sends `jobVariables(job)`, so that the build script can check the commit.
   - `findBuild` answers `absent` only when it is certain. In doubt, answer `unknown`: buildhop stops instead of building twice.
   - `getStatus` returns `BUILD_FAILED` for errors of the project and for cancelled builds, `PROVIDER_ERROR` for errors of the service, and `QUOTA_EXCEEDED` for an exhausted quota.
   - `classifyError` already handles status 402 and common wordings. Extend it only for documented signals.
   - Validate every answer with a schema, and pass the smallest list of hosts to `http`.
6. **`templates/`** and `src/project/templates.ts`: add a CI file that runs `.buildhop/build.sh` and publishes `buildhop-output`. It must not start on a push.
7. **`test/providers/adapters.test.ts`**: add a case to the contract tests.
8. **Docs**: describe the setup in `docs/providers.md` and `docs/signing.md`, then run `npm run docs:quotas`.

New adapters start as `experimental`. They become `beta` when the documentation covers every answer they use, and `stable` after real builds.

## Pinned versions

Dependabot updates the npm packages and the workflows of this repository. It does not see the actions pinned in `templates/github.yml`, the Xcode image in `templates/circleci.yml` or the version of `eas-cli` in `src/providers/eas.ts`: check them before a release.

## Release

`.npmrc` disables lifecycle scripts, so build before you publish:

```sh
npm ci && npm test && npm run build && npm pack --dry-run
npm publish
```
