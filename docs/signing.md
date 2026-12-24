# Apple signing

`simulator` and `unsigned` builds need no Apple account. An `unsigned` `.ipa` cannot be installed until you sign it with a tool of your choice.

`signed` and `testflight` builds need the paid **Apple Developer Program**. buildhop never receives your certificates: you store them on the CI service, and the build script reads them there.

| Provider        | `simulator` | `unsigned` | `signed`, `testflight` | Where the signing material is                       |
| --------------- | ----------- | ---------- | ---------------------- | --------------------------------------------------- |
| GitHub Actions  | ✅          | ✅         | ✅                     | Repository secrets                                  |
| Expo EAS        | ✅          | ❌         | ✅                     | Managed by EAS: run `eas credentials` once          |
| Codemagic       | ✅          | ✅         | ✅                     | Variable group `buildhop_signing`, marked as secret |
| Bitrise         | ✅          | ✅         | ✅                     | Secrets of the app                                  |
| CircleCI        | ✅          | ✅         | ✅                     | Environment variables of the project                |
| Azure Pipelines | ✅          | ✅         | ✅                     | Secret variables of the pipeline                    |
| Semaphore       | ✅          | ✅         | ✅                     | Secret `buildhop-signing`                           |
| Xcode Cloud     | ✅          | ❌         | ✅                     | Managed by Apple, set in the workflow               |
| Appcircle ⚠️    | ✅          | ✅         | ✅                     | Secret environment variables                        |

For Codemagic and Semaphore, also remove the comment signs in the generated file, as it explains. This keeps builds without signing working when the group does not exist.

## Values to store

| Name                            | Content                                                         | Needed for             |
| ------------------------------- | --------------------------------------------------------------- | ---------------------- |
| `BUILDHOP_CERTIFICATE_BASE64`   | `.p12` file with one certificate and its private key, in base64 | `signed`, `testflight` |
| `BUILDHOP_CERTIFICATE_PASSWORD` | Password of the `.p12` file                                     | `signed`, `testflight` |
| `BUILDHOP_PROFILES_BASE64`      | Provisioning profiles in base64, separated by spaces            | `signed`, `testflight` |
| `BUILDHOP_ASC_KEY_ID`           | ID of the App Store Connect API key                             | `testflight`           |
| `BUILDHOP_ASC_ISSUER_ID`        | Issuer ID of the key                                            | `testflight`           |
| `BUILDHOP_ASC_KEY_BASE64`       | `.p8` file, in base64                                           | `testflight`           |

Turn a file into one line of base64 with:

```sh
openssl base64 -A -in certificate.p12
```

- Put the profile of the main app first. Apps with extensions need one profile for each bundle ID. Wildcard profiles are not supported.
- The profile decides the kind of build: development, ad hoc or App Store. `testflight` needs an App Store profile.
- Give the API key the smallest role that can upload builds.

## What happens on the build machine

The script removes these values from the environment before it installs any dependency. It imports the certificate into a temporary keychain with a random password, signs, and deletes the keychain at the end.

## No Mac?

You can create the certificate with OpenSSL on Linux or Windows:

```sh
openssl req -new -newkey rsa:2048 -nodes -keyout ios.key -out ios.csr -subj "/CN=iOS signing"
# Upload ios.csr at developer.apple.com > Certificates, then download ios_distribution.cer
openssl x509 -inform der -in ios_distribution.cer -out ios.pem
openssl pkcs12 -export -legacy -inkey ios.key -in ios.pem -out certificate.p12
```

`-legacy` is for OpenSSL 3, whose default format is not accepted by the macOS keychain. Keep `ios.key` and `certificate.p12` out of the repository.
