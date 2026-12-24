# Security

## Report a vulnerability

Please do not open a public issue. Use **Security > Report a vulnerability** on the GitHub page of this repository. Only the latest version receives fixes.

## What buildhop protects

| Risk                                | Measure                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tokens in files or logs             | Tokens come from the system keychain or from environment variables. If there is no keychain, `login` fails instead of writing a file. All output is filtered, encoded forms included          |
| Tokens sent to the wrong place      | Each client has a fixed list of hosts, accepts HTTPS only and drops the credentials on redirects. Settings that become part of a host name are validated                                      |
| Tokens visible to other processes   | Tokens are never command line arguments                                                                                                                                                       |
| Untrusted code on the build machine | CI files start on request only. The GitHub workflow has read-only permissions and its actions are pinned to a commit. Signing secrets leave the environment before dependencies are installed |
| Command injection                   | Names from the project are quoted in the build script. Job, commit and target are checked against strict patterns                                                                             |
| Wrong or altered artifacts          | The build machine checks the commit and writes a SHA-256. `download` compares both. Archives are extracted into one flat folder, without links and with a size limit                          |
| Supply chain                        | Few dependencies with exact versions, a lockfile, and no install scripts                                                                                                                      |

## What it does not protect

- The hash proves that the download matches what the build machine wrote. It does not protect from a build service that was compromised.
- EAS, Xcode Cloud and Appcircle builds may come without the buildhop hash. buildhop says so when it happens.
- Anyone who can push to a branch can change the build script and read the CI secrets available to it. Limit who can push, and prefer protected secrets where the provider has them.
- Dependencies of your app run on the build machine during the build. Commit your lockfile.

## Fair use

One account per person and per service. Changes that add several accounts, automatic sign-up or ways around the limits are not accepted.
