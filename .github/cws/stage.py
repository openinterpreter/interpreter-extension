"""Trusted push gates and Chrome Web Store v2 client: submit, then publish after approval. Stdlib only."""
import hashlib
import http.client
import io
import json
import os
import re
import stat
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import quote, urlsplit

REPO = "openinterpreter/interpreter-extension"
WORKFLOW = ".github/workflows/chrome-web-store.yml"
MAIN = "refs/heads/main"
STORE = "https://chromewebstore.googleapis.com"
MAX_BYTES = 32 * 1024 * 1024
POLLS = 20
# Independent of the outer ZIP digest. Update only after reviewing LICENSE and NOTICE.
LICENSE_SHA256 = "2686e583c7a99286129fe55fbef32dc45ccf687c3c3e4c766f60f94ea63f333b"
# Exactly the files of the store extension. Nothing else may be submitted.
FILES = {"LICENSE.txt", "manifest.json", "background.js", "welcome.js", "src/welcome.html",
         "icons/GENERATED-FROM-APP-ICON.txt", "icons/icon-gray-16.png", "icons/icon-gray-32.png",
         "icons/icon-gray-48.png", "icons/icon-gray-128.png"}
# A new permission needs its reason in the store dashboard first, and Chrome asks
# every user again. Add it there, then here.
APPROVED_PERMISSIONS = {"alarms", "scripting", "contextMenus", "tabs"}
# Asked for on the extension's own page. Required instead, it would switch the
# extension off for everyone until they accept a warning.
APPROVED_OPTIONAL = {"nativeMessaging"}
APPROVED_HOSTS = {"<all_urls>"}


class Stop(Exception):
    """Only fixed diagnostics and the cleaned reason of the store may reach the runner log."""


def require(condition, message):
    if not condition:
        raise Stop(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def version(value):
    require(isinstance(value, str) and re.fullmatch(
        r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,3}", value
    ), "Invalid Chrome version")
    parts = tuple(map(int, value.split(".")))
    require(0 < max(parts) <= 65535, "Chrome version out of range")
    return parts + (0,) * (4 - len(parts))


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), "Duplicate JSON key")
    return dict(pairs)


def load_manifest(data):
    manifest = json.loads(data, object_pairs_hook=unique)
    require(manifest.get("manifest_version") == 3 and "key" not in manifest,
            "Expected production MV3 manifest without development key")
    version(manifest.get("version"))
    return manifest


def verify_permissions(manifest):
    require(set(manifest.get("permissions", [])) <= APPROVED_PERMISSIONS
            and set(manifest.get("host_permissions", [])) <= APPROVED_HOSTS
            and set(manifest.get("optional_permissions", [])) <= APPROVED_OPTIONAL
            and not {"optional_host_permissions", "content_scripts",
                     "externally_connectable", "update_url"} & manifest.keys(),
            "New permission or access: enter its reason in the store dashboard first")


def verify_notices(data):
    require(data and digest(data) == LICENSE_SHA256,
            "LICENSE.txt missing, empty or inconsistent with the reviewed notices")


def verify_zip(path, expected, manifest):
    require(not path.is_symlink() and path.is_file() and path.stat().st_size <= MAX_BYTES,
            "Missing or oversized artifact")
    data = path.read_bytes()
    require(digest(data) == expected, "Artifact SHA-256 mismatch")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = set()
        require(sum(f.file_size for f in archive.infolist()) <= MAX_BYTES, "Oversized ZIP contents")
        for entry in archive.infolist():
            name = entry.filename
            require(name not in names and name in FILES
                    and stat.S_ISREG(entry.external_attr >> 16), "Unexpected ZIP entry")
            names.add(name)
        require("LICENSE.txt" in names, "Missing root LICENSE.txt")
        require(names == FILES and archive.testzip() is None, "Incomplete or corrupt ZIP")
        verify_notices(archive.read("LICENSE.txt"))
        require(load_manifest(archive.read("manifest.json")) == manifest, "Embedded manifest mismatch")
        verify_permissions(manifest)
    return data


def ordinary_push(env, event):
    """The two revisions of an ordinary push to the protected upstream main. Anything else stops."""
    sha, before = env["GITHUB_SHA"], event["before"]
    require(env["GITHUB_REPOSITORY"] == REPO and event["repository"]["full_name"] == REPO
            and event["repository"]["fork"] is False and env["GITHUB_EVENT_NAME"] == "push"
            and env["GITHUB_REF"] == event["ref"] == MAIN and env["GITHUB_REF_PROTECTED"] == "true"
            and event["created"] is False and event["deleted"] is False and event["forced"] is False
            and env["GITHUB_WORKFLOW_REF"] == f"{REPO}/{WORKFLOW}@{MAIN}"
            and env["GITHUB_WORKFLOW_SHA"] == event["after"] == sha
            and re.fullmatch("[0-9a-f]{40}", sha) and re.fullmatch("[0-9a-f]{40}", before),
            "Expected an ordinary push to the protected upstream main")
    return sha, before


def main_tip(sha, read):
    """Later commits may follow, but main must still contain this push."""
    tip = read("git/ref/heads/main")["object"]["sha"]
    require(re.fullmatch("[0-9a-f]{40}", tip), "Invalid main revision")
    require(tip == sha or read(f"compare/{sha}...{tip}")["status"] == "ahead", "Main no longer contains this push")
    return tip


def push_gate(env, event, manifest, read, manifest_at):
    """True only for a push that raises the version on the protected upstream main."""
    sha, before = ordinary_push(env, event)
    if version(manifest["version"]) <= version(manifest_at(before)["version"]):
        print("The extension version did not rise. Nothing to submit.", flush=True)
        return False
    tip = main_tip(sha, read)
    if tip != sha and manifest_at(tip)["version"] != manifest["version"]:
        # This exact version must still be the one on main.
        print("Main already has another version. Its own run takes over.", flush=True)
        return False
    return True


def release_gate(env, event, manifest, read, released_at):
    """True only for a push that names the version on main as the one to publish."""
    sha, before = ordinary_push(env, event)
    wanted = released_at(sha)
    if wanted == released_at(before):
        print("No new version to publish.", flush=True)
        return False
    require(wanted == manifest["version"], "extension/PUBLISH must name the version in extension/manifest.json")
    tip = main_tip(sha, read)
    if tip != sha and released_at(tip) != wanted:
        print("Main already names another version. Its own run takes over.", flush=True)
        return False
    return True


def explain(data, token):
    """The reason in a refused store answer, as one short line without credentials."""
    try:
        error = json.loads(data)["error"]
        details = [d for d in error.get("details", []) if isinstance(d, dict)]
        fields = [f for d in details for f in d.get("fieldViolations", []) if isinstance(f, dict)]
        parts = [error.get("status"), error.get("message"), *(d.get("reason") for d in details),
                 *(d.get("message") for d in details), *(f.get("description") for f in fields)]
        text = " | ".join(dict.fromkeys(p for p in parts if isinstance(p, str) and p.strip()))
    except (ValueError, KeyError, TypeError, AttributeError):
        return "no readable reason"
    if token:
        text = text.replace(token, "[removed]")
    text = re.sub(r"(?i)bearer\s+\S+|ya29\.\S+|eyJ\S+|[\w~+/=-]{48,}", "[removed]", text)
    text = re.sub(r"[^ -~]+|::", " ", text)
    return text[:1000] or "no readable reason"


def request(url, token, body=None):
    # No proxy, redirect following, retries, verbose exceptions or token files.
    parsed = urlsplit(url)
    require(parsed.scheme == "https" and token != "", "Invalid HTTPS request")
    headers = {}
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    if isinstance(body, bytes):
        headers["Content-Type"] = "application/zip"
    elif body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    connection = http.client.HTTPSConnection(parsed.netloc, timeout=15)
    try:
        path = parsed.path + ("?" + parsed.query if parsed.query else "")
        connection.request("GET" if body is None else "POST", path, body, headers)
        response = connection.getresponse()
        if response.status != 200 and "https://" + parsed.netloc == STORE:
            # Only the store says why. Sign-in answers stay out of the log.
            raise Stop(f"HTTP {response.status} from the Chrome Web Store: "
                       + explain(response.read(64 * 1024), token))
        require(response.status == 200, f"HTTP {response.status}; check permissions and store state")
        result = json.loads(response.read(1024 * 1024), object_pairs_hook=unique)
        require(isinstance(result, dict) and "error" not in result, "Invalid API response")
        return result
    finally:
        connection.close()


def access_token(env, send):
    provider = env["GCP_WIF_PROVIDER"]
    account = env["GCP_SERVICE_ACCOUNT"]
    require(re.fullmatch(r"projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]+/providers/[a-z0-9-]+",
                         provider) and re.fullmatch(r"[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com", account),
            "Check federation provider and service account variables")
    audience = "//iam.googleapis.com/" + provider
    url = env["ACTIONS_ID_TOKEN_REQUEST_URL"]
    require(url.startswith("https://") and "?" in url
            and urlsplit(url).netloc.endswith(".actions.githubusercontent.com"),
            "Unexpected runner OIDC endpoint")
    oidc = send(url + "&audience=" + quote("https:" + audience, safe=""),
                env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"])["value"]
    federated = send("https://sts.googleapis.com/v1/token", None, {
        "audience": audience,
        "grantType": "urn:ietf:params:oauth:grant-type:token-exchange",
        "requestedTokenType": "urn:ietf:params:oauth:token-type:access_token",
        "scope": "https://www.googleapis.com/auth/cloud-platform",
        "subjectTokenType": "urn:ietf:params:oauth:token-type:jwt",
        "subjectToken": oidc,
    })["access_token"]
    return send("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"
                + account + ":generateAccessToken", federated, {
                    "scope": ["https://www.googleapis.com/auth/chromewebstore"],
                    "lifetime": "1200s",
                })["accessToken"]


def target(env):
    publisher, item = env["CWS_PUBLISHER_ID"], env["CWS_ITEM_ID"]
    name = f"publishers/{publisher}/items/{item}"
    require(re.fullmatch("[a-zA-Z0-9_-]+", publisher) and re.fullmatch("[a-p]{32}", item)
            and digest(name.encode()) == env["CWS_TARGET_SHA256"], "Check approved publisher/item pair")
    return name


def item(send, name, new):
    """Checked calls for exactly one store item and one version."""
    def call(url, body=None):
        result = send(url, body)
        require(result.get("name") == name and result.get("itemId") == name.split("/")[-1],
                "Unexpected store publisher or item")
        return result

    def fetch():
        state = call(STORE + "/v2/" + name + ":fetchStatus")
        require(not state.get("takenDown") and not state.get("warned"), "Check store policy status")
        return state

    def has(revision, states):
        channels = (revision or {}).get("distributionChannels")
        return bool(channels) and revision.get("state") in states and all(
            c.get("crxVersion") == new for c in channels)

    return call, fetch, has


def release(send, sleep, name, new):
    """Publish the version that Google approved and holds as staged. Never submits anything."""
    call, fetch, has = item(send, name, new)
    print("Checking existing store revisions", flush=True)
    state = fetch()
    if has(state.get("publishedItemRevisionStatus"), ("PUBLISHED",)):
        print("This version is already public. Nothing to publish.", flush=True)
        return
    require(has(state.get("submittedItemRevisionStatus"), ("STAGED",)),
            "This version is not approved and waiting in the store")
    print("Publishing the approved version once", flush=True)
    # For a staged item this call publishes. It starts no new review.
    call(STORE + "/v2/" + name + ":publish", {"publishType": "DEFAULT_PUBLISH", "blockOnWarnings": True})
    for _ in range(POLLS):
        state = fetch()
        if has(state.get("publishedItemRevisionStatus"), ("PUBLISHED",)):
            print("Public in the Chrome Web Store.", flush=True)
            return
        require("submittedItemRevisionStatus" not in state
                or has(state["submittedItemRevisionStatus"], ("STAGED", "PUBLISHED")),
                "Unexpected review state after publishing")
        sleep(10)
    raise Stop("Publishing not confirmed before timeout; check dashboard")


def stage(send, sleep, name, data, new):
    endpoint = "/v2/" + name
    call, fetch, has = item(send, name, new)

    def inspect(state=None):
        state = state or fetch()
        live = state.get("publishedItemRevisionStatus", {})
        channels = live.get("distributionChannels")
        require(live.get("state") == "PUBLISHED" and channels
                and all(version(c.get("crxVersion")) < version(new) for c in channels),
                "Expected an existing, strictly older public version")
        return state, live

    print("Checking existing store revisions", flush=True)
    first = fetch()
    if (has(first.get("publishedItemRevisionStatus"), ("PUBLISHED",))
            or has(first.get("submittedItemRevisionStatus"), ("PENDING_REVIEW", "STAGED"))):
        print("The store already has this version. Nothing to submit.", flush=True)
        return
    before, baseline = inspect(first)
    require("submittedItemRevisionStatus" not in before, "Existing submission; inspect dashboard")
    require(before.get("lastAsyncUploadState") in (None, "NOT_FOUND"),
            "Recent upload; resolve or wait for async history to clear")

    print("Uploading verified ZIP once", flush=True)
    uploaded = call(STORE + "/upload" + endpoint + ":upload", data)
    progress = ("IN_PROGRESS", "UPLOAD_IN_PROGRESS")
    asynchronous = uploaded.get("uploadState") in progress
    require(asynchronous or uploaded.get("uploadState") == "SUCCEEDED", "Upload failed or unknown")
    # v2 may omit crxVersion only for asynchronous processing. Its status
    # has no version field, so verify the submitted channels independently.
    if not asynchronous or "crxVersion" in uploaded:
        require(uploaded.get("crxVersion") == new, "Upload version mismatch")
    for _ in range(POLLS):
        state, live = inspect()
        require(live == baseline and "submittedItemRevisionStatus" not in state,
                "Store changed before submission")
        result = state.get("lastAsyncUploadState")
        if not asynchronous:
            require(result == before.get("lastAsyncUploadState"), "Concurrent async upload")
            break
        if result == "SUCCEEDED":
            break
        require(result in progress, "Async upload failed, absent or unknown")
        sleep(10)
    else:
        raise Stop("Upload timed out; inspect dashboard")

    print("Requesting staged review once", flush=True)
    submission = call(STORE + endpoint + ":publish",
                      {"publishType": "STAGED_PUBLISH", "blockOnWarnings": True})
    require(submission.get("state") in ("PENDING_REVIEW", "STAGED"),
            "Submission rejected or unexpected; check dashboard")
    for _ in range(POLLS):
        state, live = inspect()
        require(live == baseline, "Public revision changed unexpectedly")
        require(state.get("lastAsyncUploadState") in (None, "NOT_FOUND", "SUCCEEDED"),
                "Unexpected upload activity during review")
        revision = state.get("submittedItemRevisionStatus")
        if revision is not None:
            channels = revision.get("distributionChannels")
            require(channels and all(c.get("crxVersion") == new for c in channels),
                    "Submitted version missing or stale")
            require(revision.get("state") in ("PENDING_REVIEW", "STAGED"),
                    "Review rejected or unexpected state")
            # A review can take days. Google holds the version after approval.
            print("Submitted for staged review. After approval name this version in extension/PUBLISH.", flush=True)
            return
        sleep(10)
    raise Stop("Submission not confirmed before timeout; check dashboard")


def github(path, raw=False):
    args = ["gh", "api", f"repos/{REPO}/{path}"]
    if raw:
        args.extend(["-H", "Accept: application/vnd.github.raw+json"])
    result = subprocess.check_output(args, stderr=subprocess.DEVNULL)
    return result if raw else json.loads(result)


def main():
    env = os.environ
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    sha = env["GITHUB_SHA"]
    require(re.fullmatch("[0-9a-f]{40}", sha), "Invalid revision")

    def manifest_at(revision):
        return load_manifest(github("contents/extension/manifest.json?ref=" + revision, raw=True))

    def released_at(revision):
        # A missing file means that nothing was ever published this way.
        names = {entry["name"] for entry in github("contents/extension?ref=" + revision)}
        if "PUBLISH" not in names:
            return None
        text = github("contents/extension/PUBLISH?ref=" + revision, raw=True).decode("ascii").strip()
        version(text)
        return text

    manifest = manifest_at(sha)
    submit = push_gate(env, event, manifest, github, manifest_at)
    # A raised version is submitted first. Publishing it is a later push of its own.
    publish = not submit and release_gate(env, event, manifest, github, released_at)
    if sys.argv[1:] == ["check"]:
        require(subprocess.check_output(["git", "rev-parse", "HEAD"]).decode().strip() == sha
                and load_manifest(Path("extension/manifest.json").read_bytes()) == manifest,
                "Checkout mismatch")
        if submit:
            verify_permissions(manifest)
        with open(env["GITHUB_OUTPUT"], "a") as output:
            print(f"submit={str(submit).lower()}", file=output)
            print(f"publish={str(publish).lower()}", file=output)
        return
    if sys.argv[1:] == ["release"]:
        if publish:
            name = target(env)
            print("Requesting short-lived publisher access", flush=True)
            token = access_token(env, request)
            release(lambda url, body: request(url, token, body), time.sleep, name, manifest["version"])
        return
    require(sys.argv[1:] == ["stage"], "Invalid mode")
    if not submit:
        return
    artifact, = Path("handoff").iterdir()
    data = verify_zip(artifact, env["EXPECTED_SHA256"], manifest)
    name = target(env)
    print("Requesting short-lived publisher access", flush=True)
    token = access_token(env, request)
    stage(lambda url, body: request(url, token, body), time.sleep, name, data, manifest["version"])


if __name__ == "__main__":
    try:
        main()
    except Stop as error:
        sys.exit(f"{error}. Stop and reconcile before any further attempt.")
    except Exception:
        sys.exit("Invalid input, transport or service failure. Check the last phase and dashboard; do not retry.")
