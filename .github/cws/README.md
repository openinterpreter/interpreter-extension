# Chrome Web Store

A push to `main` that raises the version in `extension/manifest.json` builds the
store extension, tests it once and submits it to the Chrome Web Store for staged
review. No tag, release or approval click is needed. Google reviews it and writes
a mail when it is approved. Then it waits until we publish it.

To publish a new version: raise `version` in `extension/manifest.json`, add a
line to `extension/CHANGELOG.md`, merge to `main`. After Google's approval write
the same version into `extension/PUBLISH` and merge that. Everyone gets it then.

## What runs

- **Push to main with a changed `extension/manifest.json`.** The build job compares
  the version with the one before the push. Same or lower version: the job ends
  green and submits nothing. Pull requests, forks, other branches, tags, new or
  force-pushed branches never submit.
- **Push to main with a changed `extension/PUBLISH`.** The release job publishes the
  version in that file. It must be the one in `manifest.json`, and the store must
  hold exactly this version as approved (`STAGED`). Otherwise the job stops. It
  uploads nothing and starts no review. If the version is public already, it does nothing.
- **Manual start on main.** Only the build and a rehearsal with made-up store
  answers. No sign-in, no upload. Locally the same is
  `bash .github/cws/build.sh` from a clean repository root with Node 22.24.0,
  the pinned pnpm and Python 3.11+.
- Both run `test_stage.py`, a frozen install without lifecycle scripts, the
  browser-access-policy and relay-state suites, and one production build.
  Full CI runs separately and is required on `main`.
- The ZIP must hold exactly the files in `FILES` and the exact source manifest.
  `APPROVED_PERMISSIONS` stops a version that asks for something new, because its
  reason must be entered in the store dashboard first and Chrome asks every user
  again. Then add it in `stage.py`. The only optional permission allowed is
  `nativeMessaging`, in `APPROVED_OPTIONAL`.
- If the store refuses a request, the log shows its reason. Credentials are removed.
- The publisher and release jobs check out no code. The publisher job fetches only `stage.py`, compares it
  with the SHA-256 in the workflow, takes the ZIP of the same run by its ID and
  checks its digest again. After any edit to `stage.py` update that value from
  `sha256sum .github/cws/stage.py`.
- If `main` has moved on, the version must still be the one on `main`. If a newer
  version is there, that push submits instead.
- If the store already has this version, live or in review, the job ends green
  and does nothing. So a run can be started again after a failure.

## Two builds

`PRODUCTION` builds the store extension from `src/controlWorker.ts`,
`src/store/welcome.html`, `src/store/welcome.ts` and `manifest.json`. All other
builds are the relay extension for development and CI from `src/background.ts`
and `manifest.relay.json`.

## Production notices

`LICENSE.txt` in the ZIP is `LICENSE`, one line break and `NOTICE`, unchanged.
`LICENSE_SHA256` in `stage.py` pins the result. The store extension contains no
third-party code. When that changes, add the notice.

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

1. Protect `main`: CI required, no force pushes, no deletion. Anyone who can change
   this workflow or its scripts on `main` can change these checks. Restrict who
   can edit the variables.
2. Environment **chrome-web-store**: deployments only from the branch `main`, no
   tags. No required reviewer, otherwise every version waits for a click.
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
assertion.event_name == 'push' &&
assertion.ref_type == 'branch' && assertion.ref == 'refs/heads/main' &&
assertion.workflow_ref == 'openinterpreter/interpreter-extension/.github/workflows/chrome-web-store.yml@refs/heads/main' &&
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
The local ZIP and its hash are verified before upload. The job succeeds when the
store shows the exact new version as PENDING_REVIEW or STAGED and the public
version is unchanged. A review can take days, the job does not wait for it. Both
polling phases allow 20 reads with 10-second waits, 15-second socket timeouts and
an overall 20-minute job limit.

Another version in review or a rejected one stops the job. Cancel or finish it in
the dashboard, then start the failed run again. On any other failure look at the
last phase and at the dashboard first. Nothing is promoted, cancelled or rolled
back by itself. The pair checksum guards against configuration mistakes, not
against a malicious administrator.

## Official references

- [Chrome v2 guide](https://developer.chrome.com/docs/webstore/using-api),
  [service accounts](https://developer.chrome.com/docs/webstore/service-accounts),
  [version ordering](https://developer.chrome.com/docs/extensions/reference/manifest/version)
- [Upload](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/media/upload),
  [UploadState](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/UploadState),
  [publish](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish),
  [fetchStatus](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus),
  [ItemState](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/ItemState)
- [GitHub push events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#push),
  [environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
  [OIDC claims](https://docs.github.com/en/actions/reference/security/oidc),
  [OIDC requests](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-cloud-providers),
  [artifact validation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/store-and-share-data)
- [Google deployment federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines),
  [STS](https://docs.cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token),
  [IAM Credentials](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)
