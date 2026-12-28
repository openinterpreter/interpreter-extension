"""Trusted release gate and staged-only Chrome Web Store v2 client. Stdlib only."""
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
STORE = "https://chromewebstore.googleapis.com"
MAX_BYTES = 32 * 1024 * 1024
POLLS = 20
# Independent of the outer ZIP digest. Update only after reviewing all four inputs.
LICENSE_SHA256 = "a27c98b1e27752379c21961703c91f06670918912438560683d0a7b55d09f983"


class Stop(Exception):
    """Only fixed, non-sensitive diagnostics may reach the runner log."""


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
            require(name not in names and re.fullmatch(
                r"(?:LICENSE\.txt|manifest\.json|background\.js|tab-capture\.(?:js|html)|"
                r"icons/(?:icon-[a-z]+-[0-9]+\.png|GENERATED-FROM-APP-ICON\.txt)|"
                r"src/(?:welcome\.html|prism(?:-bash)?\.min\.js)|assets/[\w.-]+\.(?:js|css))", name
            ) and stat.S_ISREG(entry.external_attr >> 16), "Unexpected ZIP entry")
            names.add(name)
        require({"manifest.json", "background.js", "src/welcome.html", "src/prism.min.js",
                 "src/prism-bash.min.js", "tab-capture.js", "tab-capture.html"} <= names
                and archive.testzip() is None, "Incomplete or corrupt ZIP")
        require("LICENSE.txt" in names, "Missing root LICENSE.txt")
        verify_notices(archive.read("LICENSE.txt"))
        require(load_manifest(archive.read("manifest.json")) == manifest, "Embedded manifest mismatch")
    return data


def release_gate(env, event, manifest, read):
    sha = env["GITHUB_SHA"]
    tag = "extension@" + manifest["version"]
    ref = "refs/tags/" + tag
    require(env["GITHUB_REPOSITORY"] == REPO and event["repository"]["full_name"] == REPO
            and event["repository"]["fork"] is False and env["GITHUB_EVENT_NAME"] == "release"
            and event["action"] == "published" and env["GITHUB_REF"] == ref
            and env["GITHUB_REF_PROTECTED"] == "true" and env["GITHUB_RUN_ATTEMPT"] == "1"
            and env["GITHUB_WORKFLOW_REF"] == f"{REPO}/{WORKFLOW}@{ref}"
            and env["GITHUB_WORKFLOW_SHA"] == sha and re.fullmatch("[0-9a-f]{40}", sha),
            "Expected first published release on the protected upstream manifest tag")
    release = event["release"]
    require(type(release["id"]) is int and release["id"] > 0, "Invalid release ID")
    for current in (release, read(f"releases/{release['id']}")):
        require(current["id"] == release["id"] and current["tag_name"] == tag
                and current["draft"] is False and current["prerelease"] is False
                and current["published_at"] and current["target_commitish"] in ("main", sha),
                "Release must still be stable, published and target main or its exact SHA")
    obj = read("git/ref/tags/" + tag)["object"]
    if obj["type"] == "tag":
        require(re.fullmatch("[0-9a-f]{40}", obj["sha"]), "Invalid tag object")
        obj = read("git/tags/" + obj["sha"])["object"]
    require(obj["type"] == "commit" and obj["sha"] == sha
            and read("git/ref/heads/main")["object"]["sha"] == sha, "Tag or main moved")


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


def stage(send, sleep, name, data, new):
    endpoint = "/v2/" + name
    status = STORE + endpoint + ":fetchStatus"

    def call(url, body=None):
        result = send(url, body)
        require(result.get("name") == name and result.get("itemId") == name.split("/")[-1],
                "Unexpected store publisher or item")
        return result

    def inspect():
        state = call(status)
        require(not state.get("takenDown") and not state.get("warned"), "Check store policy status")
        live = state.get("publishedItemRevisionStatus", {})
        channels = live.get("distributionChannels")
        require(live.get("state") == "PUBLISHED" and channels
                and all(version(c.get("crxVersion")) < version(new) for c in channels),
                "Expected an existing, strictly older public version")
        return state, live

    print("Checking existing store revisions", flush=True)
    before, baseline = inspect()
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
            if revision.get("state") == "STAGED":
                print("Verified new version STAGED. Manual promotion only.")
                return
            require(revision.get("state") == "PENDING_REVIEW", "Review rejected or unexpected state")
        sleep(10)
    raise Stop("Review not confirmed STAGED before timeout; check dashboard, do not resubmit")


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
    manifest = load_manifest(github("contents/extension/manifest.json?ref=" + sha, raw=True))
    release_gate(env, event, manifest, github)
    if sys.argv[1:] == ["check"]:
        require(subprocess.check_output(["git", "rev-parse", "HEAD"]).decode().strip() == sha
                and load_manifest(Path("extension/manifest.json").read_bytes()) == manifest,
                "Checkout mismatch")
        return
    require(sys.argv[1:] == ["stage"], "Invalid mode")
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
