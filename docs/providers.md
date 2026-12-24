# Provider setup

The steps are the same everywhere: add the app on the site of the service, run `buildhop init`, commit and push the generated files, then store a token. `buildhop doctor` tells you what is missing. Use **one account per service**.

In a script, answer the questions of `init` with `--set`:

```sh
buildhop init --provider codemagic bitrise \
  --set codemagic.appId=ID --set bitrise.appSlug=SLUG
```

If a CI file already exists and is yours, `init` leaves it alone. Copy the `buildhop` part from the matching file in [`templates/`](../templates).

Tokens can stay in the system keychain (`buildhop login <provider>`) or in the environment variables below.

## GitHub Actions

- The repository must be on github.com, and `.github/workflows/buildhop.yml` must be on the **default branch**: GitHub does not start a manual workflow otherwise.
- Token: buildhop uses your `gh` session if there is one. Otherwise create a fine-grained token limited to this repository, with _Actions: read and write_. Variables: `BUILDHOP_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`.
- Usage: the billing API of GitHub accepts classic tokens only. Without one, buildhop estimates the usage from the builds started on this machine.
- Settings: `plan` (`free` or `pro`), `billingDay`, `workflow`.

## Expo EAS

- Link the project once with `eas init`. For signed builds, run `eas credentials` once to create the certificates.
- `init` adds the profiles `buildhop-simulator`, `buildhop-signed` and `buildhop-testflight` to `eas.json`, and keeps the rest of the file.
- Token: `EXPO_TOKEN`.
- buildhop runs `eas-cli`: yours if it is installed, otherwise a pinned version through `npx`.
- Accounts on a paid plan are refused, because extra builds are billed.

## Codemagic

- Add the app to your **personal account**: Teams have no free minutes. The app ID is in its address.
- Token: `CODEMAGIC_API_TOKEN`, from the integrations in the user settings.

## Bitrise

- Add the app and choose to keep `bitrise.yml` in the repository. The file must also be on the default branch.
- The free plan allows one private app.
- Token: `BITRISE_TOKEN`, a personal access token.
- Setting: `billingDay`.

## CircleCI

- Add the project. The slug has the form `gh/owner/repo`.
- Token: `CIRCLECI_TOKEN`, a personal API token.
- The generated `.circleci/config.yml` does nothing on a push. If you already have one, merge the parameters, the job and the workflow of the template.
- buildhop sees the credits of its own workflow only, so other jobs make the real remainder lower.
- Setting: `billingDay`.

## Azure Pipelines

- Create a pipeline from the existing file `azure-pipelines.buildhop.yml`. Its number is `definitionId` in the address.
- For private projects, the free minutes must be enabled first by linking an Azure subscription. Leave the paid parallel jobs at 0.
- Token: `AZURE_DEVOPS_EXT_PAT`, with _Build: read and execute_.
- Jobs stop after 60 minutes on the free tier.
- Setting: `billingDay`.

## Semaphore

- Add the project and copy its ID. The organization is the first part of its address.
- Token: `SEMAPHORE_API_TOKEN`.
- The usage is always an estimate, because the API reports neither credits nor durations.
- Setting: `billingDay`.

## Xcode Cloud

- It needs the Apple Developer Program and a **committed Xcode project**, so an Expo app must keep its `ios` folder in the repository.
- Create a workflow in Xcode or App Store Connect for each target you want: simulator, signed, testflight. Give each one a **manual start condition** that includes your branch, so that pushes do not use your hours.
- `init` writes `ci_scripts/ci_post_clone.sh`, which installs the dependencies.
- Credentials: an App Store Connect API key. Variables: `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_PRIVATE_KEY`.
- The API cannot cancel a build. buildhop never moves away from an Xcode Cloud build that is still active.
- Settings: `workflows.simulator`, `workflows.signed`, `workflows.testflight`, `billingDay`.

## Appcircle (experimental)

- Appcircle documents its endpoints but not its answers. buildhop follows the official command line client and stops at anything unexpected.
- In the workflow, keep the Git clone step, add a **Custom Script** step, and end with **Export Build Artifacts**:

  ```sh
  cd "$AC_REPOSITORY_DIR"
  bash .buildhop/build.sh
  cp buildhop-output/* "$AC_OUTPUT_DIR/"
  ```

- Settings: `branchId`, `workflowId`, `configurationId`.
- Token: `APPCIRCLE_ACCESS_KEY`, a personal access key.
