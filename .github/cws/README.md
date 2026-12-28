# Chrome Web Store staged review

This workflow handles updates to an existing public extension. Keep it disabled
until the repository protections, identity policy, dashboard association and
variables below have been independently verified. The protected job can submit
for review. A person must decide whether to promote a staged version separately.

## What runs

- Manual dispatch on upstream main has no inputs. It only runs the build job.
  From a clean repository root the equivalent is `bash .github/cws/build.sh`
  with Node 22.24.0, the root Corepack pnpm pin and Python 3.11+. Dependency
  installation needs the package registry or a populated local store.
  Store responses and identity test doubles are in memory. No OIDC request,
  Google connection or artifact upload occurs on this path.
- Both paths run `python3 -B .github/cws/test_stage.py`, a filtered frozen
  install without lifecycle scripts, and the existing serial browser-access-policy
  and relay-state Vitest suites. The extension build runs TypeScript, Vite in
  production mode and vendored Prism staging once. Full Playwriter CI remains
  separate. Require its success on main before release. This path needs neither
  the browser submodule nor a browser download.
- Only the first attempt of a stable published release on
  `openinterpreter/interpreter-extension` may proceed. The protected tag must be
  exactly `extension@<extension/manifest.json version>`. The release target must
  be main or its SHA. Main, the peeled tag, the event and the workflow must all
  resolve to that same commit, including after environment approval. A moving
  main fails closed. No version is changed here.
- The ZIP has a root manifest equal to the entire source manifest. The build
  checks its allowed paths, regular files, CRCs, 32 MiB bounds and SHA-256,
  then passes those bytes to strict local mocks. Only the raw ZIP is uploaded.
  Its action digest must equal the recorded SHA-256. The new runner retrieves
  that run's immutable artifact by ID without extraction. It rechecks the digest
  and manifest before requesting identity and sends that same byte buffer.
  Only the SHA-256-pinned stdlib publisher is retrieved as code from the release
  SHA. After reviewing any edit to stage.py, update the literal from
  `sha256sum .github/cws/stage.py` in the workflow. No checkout, build tools,
  artifact code or dependency installation run in the publisher.
- Protect main and release tags before trusting this design. Anyone able to
  replace this workflow on a trusted tag could replace its checks as well.

## Production notices

The production packager creates one root `LICENSE.txt` inside the ZIP. It
joins the following unmodified byte sequences, with headings identifying
the shipped files and two LF separators between sections.

| Input | Attribution |
| --- | --- |
| `LICENSE` | Repository license |
| `NOTICE` | Repository attribution notice |
| `extension/node_modules/zustand/LICENSE` | Zustand 5.0.8 bundled into background.js |
| `extension/vendor/prism-1.29.0/LICENSE` | PrismJS 1.29.0 for src/prism.min.js and src/prism-bash.min.js |

The build checks the installed Zustand package name and version, and compares
both staged PrismJS files byte for byte with the adjacent vendored files.
This is the vendored PrismJS distribution used by the welcome page. Other
Prism dependencies in the workspace do not supply these files.

The reviewed SHA-256 of the complete entry is
`a27c98b1e27752379c21961703c91f06670918912438560683d0a7b55d09f983`.
Both jobs check that pin independently of the outer ZIP digest. The build
also checks it before creating the ZIP. The publisher reads the entry
without extracting or executing any archive content. The manifest and
development package are untouched.

When updating a dependency or notice, verify the source texts and shipped
files together. Preserve each source byte including trailing newlines.
Review the complete entry before changing `LICENSE_SHA256` in `stage.py`
and refresh the publisher checksum in the workflow.

## Required settings for administrators

Use repository Actions variables with no conflicting environment overrides.
Do not add credentials, refresh tokens or service account keys.

| Variable | Expected value |
| --- | --- |
| `CWS_PUBLISHER_ID` | Dashboard publisher ID |
| `CWS_ITEM_ID` | Approved existing extension ID, 32 lowercase letters a–p |
| `CWS_TARGET_SHA256` | Lowercase SHA-256 of UTF-8 `publishers/<publisher-id>/items/<item-id>` without a newline, computed independently from the approved dashboard pair |
| `GCP_WIF_PROVIDER` | `projects/<project-number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `GCP_SERVICE_ACCOUNT` | Dedicated service account email ending in `.iam.gserviceaccount.com` |

The keyless production manifest cannot establish the Store item ID.
Keep the target digest independently reviewed against the dashboard pair.
A different valid pair with a recomputed digest would also pass. Restrict
edits to these variables and review all three together before approval.
Neither development nor production IDs are embedded in the workflow.

1. Require reviewed changes and CI on main, including ownership review of the
   workflow, supporting scripts and build inputs. Limit creation of
   `extension@*` tags and releases to trusted maintainers, forbid tag updates
   and deletion, and use immutable releases. Permit only approved pinned actions.
   Restrict variable administration and disable debug tracing.
2. Pre-create the **chrome-web-store** environment with required independent
   reviewers, no self-review or admin bypass, and selected **tags** matching
   `extension@*` only. Allow no branches. Review the release SHA, workflow,
   ZIP digest and target before approval. Confirm no other store writer or
   pending draft operation. Never rely on an auto-created environment.
3. Enable IAM, Resource Manager, Security Token Service, Service Account
   Credentials and Chrome Web Store APIs as applicable. Link the dedicated
   service account email under the correct publisher's dashboard Account
   settings. Check for an existing association first. Chrome documents one
   account per publisher and publisher-wide access. Use no project-wide roles
   for the account. Confirm listing, privacy, package and policy prerequisites.
4. Use a dedicated pool and GitHub OIDC provider with issuer
   `https://token.actions.githubusercontent.com` and audience
   `https://iam.googleapis.com/<GCP_WIF_PROVIDER>`. Map
   `google.subject=assertion.sub` and `attribute.repository_id=assertion.repository_id`.
   Substitute the verified numeric upstream IDs as strings in this provider
   condition. Require all terms, including the environment and exact workflow.

```cel
assertion.repository_owner_id == '<owner-id>' &&
assertion.repository_id == '<repository-id>' &&
assertion.repository == 'openinterpreter/interpreter-extension' &&
assertion.environment == 'chrome-web-store' &&
assertion.runner_environment == 'github-hosted' &&
assertion.event_name == 'release' && assertion.run_attempt == '1' &&
assertion.ref_type == 'tag' &&
assertion.ref.matches('^refs/tags/extension@[0-9]+([.][0-9]+){0,3}$') &&
assertion.workflow_ref == 'openinterpreter/interpreter-extension/.github/workflows/chrome-web-store.yml@' + assertion.ref &&
assertion.workflow_sha == assertion.sha
```

5. Grant only `roles/iam.workloadIdentityUser` on this service account to
   `principalSet://iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool>/attribute.repository_id/<repository-id>`.
   Do not trust the entire pool or add another provider to it. STS uses the
   provider resource prefixed by `//iam.googleapis.com/` and the cloud-platform
   scope for impersonation. IAM generates a 1,200-second token with only
   `https://www.googleapis.com/auth/chromewebstore`. Tokens stay in process
   memory. GitHub contents read is used for revision checks. Only the
   environment job gets id-token write.

## Failure handling and API limits

The only store host is `chromewebstore.googleapis.com`. A v2 fetchStatus
preflight requires the exact name and item ID, an older published version in
every channel, no existing submitted revision, and no conflicting async history.
A recent async result can remain visible for 24 hours. Resolve it or wait.
The publisher sends one raw ZIP to /upload/v2/...:upload. Synchronous success
must include the exact version. For IN_PROGRESS (also the documented
UPLOAD_IN_PROGRESS spelling), it polls lastAsyncUploadState until SUCCEEDED.
A missing or failed result stops the run. It rechecks for a competing submission
or changed public revision before the single v2 :publish request, with
STAGED_PUBLISH, warnings blocking and review enabled by default.

An async upload may omit crxVersion. fetchStatus provides neither an upload
identifier nor an unsubmitted draft version or digest. It cannot bind a draft
atomically to :publish. Keep other writers excluded for the whole operation.
The local ZIP and its hash are verified before upload. Final success requires
submittedItemRevisionStatus STAGED with the exact new crxVersion in every
channel and an unchanged prior public revision. Published, stale, rejected,
unknown and mixed versions never count as staged. Pending review can outlast
the job. Both polling phases allow 20 reads with 10-second waits, 15-second
socket timeouts and an overall 20-minute job limit.

On failure, check the last phase and inspect the dashboard privately. Reconcile
the submitted version, review status and upload history before any action.
Never retry an uncertain submission. No automatic promotion, cancellation,
rollback or second submission is implemented. Job serialization, first-attempt
gating and store checks reduce duplicate risk. The API supplies no transactional
exactly-once guarantee. The pair checksum guards configuration mistakes, not
a malicious administrator. Neither live permissions nor store behavior can be
verified by a local rehearsal.

## Official references

- [Chrome v2 guide](https://developer.chrome.com/docs/webstore/using-api),
  [service accounts](https://developer.chrome.com/docs/webstore/service-accounts),
  [version ordering](https://developer.chrome.com/docs/extensions/reference/manifest/version)
- [Upload](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/media/upload),
  [UploadState](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/UploadState),
  [publish](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish),
  [fetchStatus](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus),
  [ItemState](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/ItemState)
- [GitHub release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release),
  [environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
  [OIDC claims](https://docs.github.com/en/actions/reference/security/oidc),
  [OIDC requests](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-cloud-providers),
  [artifact validation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/store-and-share-data)
- [Google deployment federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines),
  [STS](https://docs.cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token),
  [IAM Credentials](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)
