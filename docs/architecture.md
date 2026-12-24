# Architecture

```text
src/core        Pure rules: scheduler, duration estimates, job states, quota periods
src/app         Orchestrator, configuration, usage accounting, downloads, ports
src/providers   One adapter per service, plus the catalogue read from providers.json
src/infra       HTTP client, keychain, redaction, Git, history on disk, archives
src/project     Project detection and generated CI files
src/cli         Commands and output
templates       Build script and CI files copied into the user's repository
```

`src/core` imports nothing outside itself and has no clock. `src/app/ports.ts` defines the interfaces that the orchestrator needs, so tests replace the network, the clock and the disk.

## A job

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> RUNNING
  RUNNING --> SUCCESS
  RUNNING --> BUILD_FAILED
  QUEUED --> QUOTA_EXCEEDED
  RUNNING --> QUOTA_EXCEEDED
  QUEUED --> PROVIDER_ERROR
  RUNNING --> PROVIDER_ERROR
  QUOTA_EXCEEDED --> QUEUED: next provider
  PROVIDER_ERROR --> QUEUED: next provider
```

1. The orchestrator collects the quota and the duration estimate of each provider. The scheduler ranks them.
2. It writes the attempt to the history **before** asking for the build, then calls `trigger`.
3. It polls the state until the build ends, with a limit on the time in the queue and on the total time.
4. `SUCCESS` and `BUILD_FAILED` end the job. After `QUOTA_EXCEEDED` and `PROVIDER_ERROR` the provider is ruled out, and the scheduler chooses again.

## Never two builds

The hard case is a request whose answer is lost: the build may exist or not.

- Every job has a random id, sent to the provider with the commit. `findBuild` looks for it.
- If the build is found, buildhop follows it. If it is certainly absent, the job moves on.
- If the provider cannot tell, buildhop stops with exit code 3 and explains what to check. `cancel --forget` closes the job after that check.
- Before a hop, a build that is still active is cancelled, and buildhop waits until the provider confirms it. If this fails, there is no hop.
- A build cancelled by a person counts as `BUILD_FAILED`: someone wanted it to stop, so it must not start again elsewhere.
- A second `build` of the same commit and target is refused while the first one is active.

## Quotas

Each quota says where it comes from:

| Source    | Meaning                                                                                    |
| --------- | ------------------------------------------------------------------------------------------ |
| `api`     | The provider reports its own usage                                                         |
| `derived` | buildhop adds up the durations in the provider's build list                                |
| `ledger`  | Estimate from the builds started on this machine, for providers that report nothing useful |

While a build runs, its prudent cost is reserved, so a second build does not count on the same minutes. Only successful builds change the duration estimates: failed ones stop early and would make them too low. Before the first build, the estimate starts from a default for the framework, or from `estimate` in `buildhop.json`.

An unknown reset date stays unknown until `billingDay` is set. A quota that cannot be read rules the provider out for that job.

## The build script

`.buildhop/build.sh` runs on every service except EAS, so that the result does not depend on the provider. It checks the job, the commit and the target, installs the dependencies, runs Xcode or Flutter, and writes two files to `buildhop-output`: the app and `buildhop-build.json`, with the job, the commit and the SHA-256. `buildhop download` compares them. Xcode Cloud runs Xcode by itself and uses the script only to install the dependencies.

## Files

| Where                               | What                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `buildhop.json`                     | Settings, in the repository. It holds no secrets                            |
| State folder of the system          | History of the jobs and duration estimates. `BUILDHOP_STATE_DIR` changes it |
| System keychain, service `buildhop` | Tokens                                                                      |
| `buildhop-output/`                  | Downloads, ignored by Git                                                   |
