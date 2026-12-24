# buildhop

![The free plans of nine CI services drawn as a hopscotch court: a stone marks the one that ran out, and the build hops over it.](site/og.png)

**Run iOS builds on the free plans of nine CI services, and hop to the next one when a quota runs out.**

[Italiano](README.it.md) · [Provider setup](docs/providers.md) · [Apple signing](docs/signing.md) · [Architecture](docs/architecture.md)

Every CI service gives away a few macOS minutes each month. buildhop reads what is left on each of them, starts your build where there is the most room, and moves on when a service says that the quota is over. You need no Mac and no paid plan. It works with Expo, React Native, Flutter and native Swift projects.

```console
$ buildhop build
Job bh-3f9c0a7d21e4: simulator build of 8c1f2ab (main)

-> github
     cost      c = $1.12
     quota     r = $12.00 - $0.00 = $12.00, r/Q = 100%
   codemagic
     cost      c = 18 min
     quota     r = 250 min - 10 min = 240 min, r/Q = 96%

github answered QUOTA_EXCEEDED: Monthly spending limit reached
Trying the next provider.

Started on codemagic
codemagic: RUNNING
codemagic: SUCCESS

Built on codemagic.
Checksum verified against the build machine.
```

The output is shortened: the real one also shows durations, sources and reset dates.

> [!IMPORTANT]
> **Project status: 0.1, an early version.** GitHub Actions has run a [real build](https://github.com/alessandracosteant/buildhop-sample/actions/runs/51591701138) of a [sample SwiftUI app](https://github.com/alessandracosteant/buildhop-sample) for the simulator. The other eight adapters were written from the official documentation and are tested against simulated answers only. Apple signing has not run on a real Mac yet. [What was tested](#what-was-tested) has the details. Reports are welcome.

## Quick start

You need Node.js 22.12 or later and Git. buildhop is not on npm yet, so install it from the source:

```sh
git clone https://github.com/alessandracosteant/buildhop.git
cd buildhop
npm ci && npm run build && npm link
buildhop demo   # simulated providers: no account and no network
```

Then, in the repository of your app:

```sh
buildhop init --provider github codemagic   # detects the app and writes the CI files
git add . && git commit -m "ci: add buildhop" && git push
buildhop login codemagic                    # GitHub reuses your "gh" session
buildhop doctor                             # checks everything, starts nothing
buildhop build --dry-run                    # shows the choice and the figures
buildhop build
```

The app lands in `buildhop-output/<job>/`. [docs/providers.md](docs/providers.md) explains what to click on each site.

## Free quotas

<!-- quotas:start -->

| Provider        | Free quota     | About              | Resets                   | Targets                                 | Can it charge you?   | Checked                                                                                          |
| --------------- | -------------- | ------------------ | ------------------------ | --------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| GitHub Actions  | $12            | 193 min of macOS   | billing cycle            | simulator, unsigned, signed, testflight | Only if you allow it | [2026-12-24](https://docs.github.com/en/billing/concepts/product-billing/github-actions)         |
| Expo EAS Build  | 15 builds      | -                  | 1st of the month         | simulator, signed, testflight           | No                   | [2026-12-24](https://expo.dev/pricing)                                                           |
| Codemagic       | 250 minutes    | 250 min of macOS   | 1st of the month         | simulator, unsigned, signed, testflight | Only if you allow it | [2026-12-24](https://docs.codemagic.io/billing/pricing/)                                         |
| Bitrise         | 500 minutes    | 500 min of macOS   | billing cycle            | simulator, unsigned, signed, testflight | Only if you allow it | [2026-12-24](https://bitrise.io/pricing)                                                         |
| CircleCI        | 30,000 credits | 150 min of macOS   | billing cycle            | simulator, unsigned, signed, testflight | No                   | [2026-12-24](https://circleci.com/pricing/price-list/)                                           |
| Azure Pipelines | 1,800 minutes  | 1,800 min of macOS | billing cycle            | simulator, unsigned, signed, testflight | Only if you allow it | [2026-12-24](https://learn.microsoft.com/en-us/azure/devops/pipelines/licensing/concurrent-jobs) |
| Semaphore       | $15            | 166 min of macOS   | billing cycle            | simulator, unsigned, signed, testflight | Unclear: add no card | [2026-12-24](https://semaphore.io/pricing)                                                       |
| Xcode Cloud     | 1,500 minutes  | 1,500 min of macOS | billing cycle            | simulator, signed, testflight           | Only if you allow it | [2026-12-24](https://developer.apple.com/xcode-cloud/)                                           |
| Appcircle ⚠️    | 20 builds      | -                  | date set by the provider | simulator, unsigned, signed, testflight | Unclear: add no card | [2026-12-24](https://appcircle.io/pricing)                                                       |

<!-- quotas:end -->

The table is generated from [`providers.json`](providers.json), where each limit has its source and the date it was checked. "About" divides the quota by the price of the macOS machine that buildhop uses. ⚠️ marks an experimental adapter.

- **GitHub Actions**: the quota applies to private repositories. Standard runners are free for public ones, so buildhop tries GitHub first there.
- **Expo EAS** builds Expo and React Native projects only. The Free plan is for hobby, student and pre-revenue projects.
- **Xcode Cloud** comes with the paid Apple Developer Program.

### Avoiding charges

buildhop never activates a paid plan, but it cannot see every setting of your accounts. Before you start:

- **GitHub**: set the Actions budget to $0 and turn on "Stop usage when budget limit is reached".
- **Codemagic**: keep billing disabled. **Bitrise**: keep pay-as-you-go off.
- **Azure**: keep the number of paid parallel jobs at 0.
- **Semaphore, Appcircle**: do not add a payment method.
- **EAS**: nothing to do. buildhop refuses accounts on a paid plan.

`buildhop init` and `buildhop doctor` repeat the advice for the services you use.

## Commands

| Command                                 | What it does                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `init`                                  | Detects Expo, React Native, Flutter or Swift, and writes `buildhop.json` and the CI files. It never overwrites a file that you wrote. |
| `login <provider>`, `logout <provider>` | Stores or deletes a token in the system keychain.                                                                                     |
| `quota`                                 | Shows what is left on each provider. `--json` for scripts.                                                                            |
| `build`                                 | Builds the current commit. `--dry-run` shows the choice, `--target` and `--provider` override it.                                     |
| `status [job]`                          | Lists recent jobs, or shows one.                                                                                                      |
| `download [job]`                        | Downloads the artifacts and checks their SHA-256.                                                                                     |
| `cancel [job]`                          | Cancels a running build.                                                                                                              |
| `doctor`                                | Checks the repository, the credentials and the quotas.                                                                                |
| `demo`                                  | Shows a hop between simulated providers.                                                                                              |

Exit codes: `0` success, `1` failure, `2` no provider available, `3` a build may still be running.

buildhop builds the commit that you pushed, not your working folder. It refuses to start with uncommitted or unpushed changes.

## How the choice works

```mermaid
flowchart TD
  A[buildhop build] --> B[Read the quota of each provider]
  B --> C{Is there a provider that supports<br/>the project, with r ≥ c?}
  C -- no --> D[Show the next reset]
  C -- yes --> E[Take the largest share r / Q]
  E --> F[Start the build]
  F --> G{Result}
  G -- SUCCESS --> H[Download and verify]
  G -- BUILD_FAILED --> I[Stop: it would fail elsewhere too]
  G -- "QUOTA_EXCEEDED or PROVIDER_ERROR" --> J{Is the old build surely over?}
  J -- yes --> K[Rule this provider out] --> C
  J -- no --> L[Stop: never build twice]
```

- **What is left**: `r = Q - u`, in the unit of the provider. The usage `u` comes from the API when there is one. Otherwise it is added up from past builds and shown as an estimate.
- **Expected duration**: `m = 0.3 x + 0.7 m`, updated after each successful build of this app on that provider. The deviation `s` is updated in the same way.
- **Prudent cost**: `c` is 1 build, or `m + 2s` minutes, or `(m + 2s) × price`.
- **Choice**: the largest `r / Q` among the providers with `r ≥ c`. On a tie, the one that resets first.

Each provider is tried once per job at most. A compilation error never causes a hop, because it would fail in the same way and waste quota.

Set your own order in `buildhop.json`:

```json
{
  "version": 1,
  "target": "simulator",
  "order": ["codemagic", "github"],
  "providers": {
    "github": { "billingDay": 14 },
    "codemagic": { "appId": "your-app-id" }
  }
}
```

`billingDay` is the day your quota resets. Without it, buildhop says that the date is unknown instead of guessing.

## Targets and Apple signing

| Target       | Result                                              | Apple Developer Program |
| ------------ | --------------------------------------------------- | ----------------------- |
| `simulator`  | `.app` for the iOS Simulator, zipped                | Not needed              |
| `unsigned`   | `.ipa` without a signature, to sign later           | Not needed              |
| `signed`     | `.ipa` for registered devices, or for the App Store | Needed                  |
| `testflight` | `.ipa`, also uploaded to TestFlight                 | Needed                  |

The App Store uses the same upload: submit the TestFlight build for review in App Store Connect. EAS and Xcode Cloud have no `unsigned` target. [docs/signing.md](docs/signing.md) explains where each service keeps the certificates.

## Security

- Tokens live in the system keychain or in environment variables. They never go to files, logs or the repository, and all output is filtered.
- Each token is sent only to the hosts of its own service, over HTTPS.
- The CI files start on request only. The GitHub workflow has read-only permissions, and its actions are pinned to a commit.
- The build machine checks that it has the requested commit. Downloads are checked against the hash it wrote.
- **One account per service.** buildhop does not support several accounts, does not create accounts and does not work around limits. The terms of many of these services forbid it.

See [SECURITY.md](SECURITY.md) to report a problem.

## What was tested

| Tested                 | How                                                                                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler and failover | Unit tests and property-based tests: it never picks a provider that is not eligible, and it always ends                                                         |
| GitHub Actions         | Real: quota, build, state and download of a simulator build ([run](https://github.com/alessandracosteant/buildhop-sample/actions/runs/51591701138), 2026-12-24) |
| All nine adapters      | Contract tests against simulated answers, written from the official documentation                                                                               |
| Command line           | End to end with a real Git repository and simulated services                                                                                                    |
| Build script           | Logic run on Linux, on Bash 3.2 (the macOS version) and 5, with stand-ins for the Apple tools; ShellCheck                                                       |
| CI files               | Checked against the official or published schemas for GitHub, Codemagic, Bitrise, CircleCI and Azure                                                            |
| System keychain        | Real, on Linux only                                                                                                                                             |

| Not tested yet            |                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The other eight providers | No real build yet                                                                                                                                                                                       |
| On a real Mac             | Expo, React Native and Flutter apps, CocoaPods, the `unsigned` target, signing and TestFlight                                                                                                           |
| Quota messages            | GitHub, Bitrise, CircleCI, Semaphore and Azure do not document how an exhausted quota looks. buildhop recognises known wordings. If it sees another one, it reports `PROVIDER_ERROR` and still moves on |

## Compared with ios-builder

[MobAI-App/ios-builder](https://github.com/MobAI-App/ios-builder) (MIT, written in Go) also starts iOS builds on free CI plans, and buildhop owes the idea to projects like it. No code was reused.

|                   | buildhop                                                           | ios-builder                                                    |
| ----------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| Provider          | Chosen by remaining quota                                          | Chosen by you                                                  |
| Quota runs out    | Moves to the next provider                                         | You choose another one; no automatic retry, by design          |
| Services          | 9, with EAS, CircleCI, Azure, Semaphore, Xcode Cloud and Appcircle | GitHub Actions, Codemagic, Bitrise                             |
| What it builds    | The commit you pushed                                              | A snapshot of the working folder, uncommitted changes included |
| Signing setup     | You provide the certificates                                       | Automated                                                      |
| Simulator sharing | No                                                                 | Yes                                                            |

Choose ios-builder if you want to build work in progress or to have signing set up for you.

## Services left out

<!-- excluded:start -->

- **Harness**: Free credits cover macOS, but usage beyond them is invoiced in arrears instead of being blocked. ([source](https://www.harness.io/pricing), 2026-12-24)
- **Buildkite**: The Free plan has no hosted Mac minutes. ([source](https://buildkite.com/pricing), 2026-12-24)
- **GitLab.com**: Hosted macOS runners need Premium, Ultimate or the open source programme. ([source](https://docs.gitlab.com/ci/runners/hosted_runners/macos/), 2026-12-24)
- **Cirrus CI**: The service was shut down on 2026-06-01. ([source](https://cirruslabs.org/), 2026-12-24)
- **Travis CI**: No recurring free macOS minutes were found. ([source](https://www.travis-ci.com/pricing/), 2026-12-24)
- **AppVeyor**: No free hosted macOS builds were found. ([source](https://www.appveyor.com/pricing/), 2026-12-24)
- **Buddy**: Only a time-limited trial. ([source](https://buddy.works/pricing), 2026-12-24)
- **Capawesome Cloud**: Only a time-limited trial. ([source](https://capawesome.io/cloud/pricing/), 2026-12-24)
- **Capgo Builder**: Only a time-limited trial. ([source](https://capgo.app/pricing/), 2026-12-24)
- **Bitbucket Pipelines**: No hosted macOS runners were found. ([source](https://support.atlassian.com/bitbucket-cloud/docs/runners/), 2026-12-24)
- **Ionic Appflow**: No free iOS builds were found. ([source](https://ionic.io/appflow), 2026-12-24)

<!-- excluded:end -->

## Add a provider

A provider is an adapter with one interface: `supports`, `getQuota`, `trigger`, `findBuild`, `getStatus`, `cancel`, `getArtifact`, `download`, `classifyError`. [CONTRIBUTING.md](CONTRIBUTING.md#add-a-provider) lists the steps. The contract tests check the rest for you.

## License

[MIT](LICENSE). buildhop is not affiliated with Apple or with any of the services above.
