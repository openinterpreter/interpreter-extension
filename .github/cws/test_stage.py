"""Synthetic v2 fixtures. No server, network, runner credentials or token exchange."""
import contextlib
import io
import unittest
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from pathlib import Path
from unittest.mock import patch

import package_zip as pack
import stage as s

ITEM = "a" * 32
NAME = "publishers/mock-publisher/items/" + ITEM
IDENTITY = {"name": NAME, "itemId": ITEM}
STATUS = "https://chromewebstore.googleapis.com/v2/" + NAME + ":fetchStatus"
UPLOAD = "https://chromewebstore.googleapis.com/upload/v2/" + NAME + ":upload"
PUBLISH = "https://chromewebstore.googleapis.com/v2/" + NAME + ":publish"
BODY = {"publishType": "STAGED_PUBLISH", "blockOnWarnings": True}
NEW = "2.1.0"
OLD = "1.0.0"


def revision(state, version):
    return {"state": state, "distributionChannels": [{"crxVersion": version, "deployPercentage": 100}]}


def status(review=None, version=NEW, live=OLD, **extra):
    result = dict(IDENTITY, publishedItemRevisionStatus=revision("PUBLISHED", live), **extra)
    if review:
        result["submittedItemRevisionStatus"] = revision(review, version)
    return result


def sequence(data=b"synthetic", new=NEW, progress="IN_PROGRESS"):
    previous = OLD if new == NEW else "0.0.0.1"
    if s.version(new) <= s.version(previous):
        raise s.Stop("Dry run requires a version newer than the smallest Chrome version")
    before = status(live=previous)
    done = dict(before, lastAsyncUploadState="SUCCEEDED")
    return [
        (STATUS, None, before),
        (UPLOAD, data, dict(IDENTITY, uploadState=progress)),
        (STATUS, None, dict(before, lastAsyncUploadState="IN_PROGRESS")),
        (STATUS, None, done),
        (PUBLISH, BODY, dict(IDENTITY, state="PENDING_REVIEW")),
        (STATUS, None, dict(done, submittedItemRevisionStatus=revision("PENDING_REVIEW", new))),
        (STATUS, None, dict(done, submittedItemRevisionStatus=revision("STAGED", new))),
    ]


class Script:
    def __init__(self, steps):
        self.steps = list(steps)

    def __call__(self, url, body):
        if not self.steps:
            raise AssertionError("Unexpected call or retry")
        path, expected, reply = self.steps.pop(0)
        if path != url or expected != body:
            raise AssertionError("Unexpected method, URL or body")
        if isinstance(reply, Exception):
            raise reply
        return reply

    def complete(self):
        if self.steps:
            raise AssertionError("Required API calls missing")


def dry_run(data, new):
    print("Offline simulation only. All store responses are synthetic.", flush=True)
    mock = Script(sequence(data, new))
    with patch.object(s, "request", side_effect=AssertionError("Network forbidden")), \
         patch.object(s, "access_token", side_effect=AssertionError("Authentication forbidden")):
        s.stage(mock, lambda _: None, NAME, data, new)
    mock.complete()


class Store(unittest.TestCase):
    def setUp(self):
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def run_script(self, steps, error=None):
        mock = Script(steps)
        with self.assertRaisesRegex(s.Stop, error) if error else contextlib.nullcontext():
            s.stage(mock, lambda _: None, NAME, b"synthetic", NEW)
        mock.complete()

    def fail_at(self, index, reply, error):
        steps = sequence()
        self.run_script(steps[:index] + [(*steps[index][:2], reply)], error)

    def test_async_and_sync(self):
        dry_run(b"synthetic", NEW)
        self.run_script(sequence(progress="UPLOAD_IN_PROGRESS"))
        steps = sequence()
        self.run_script([steps[0], (UPLOAD, b"synthetic", dict(IDENTITY, uploadState="SUCCEEDED",
                         crxVersion=NEW)), steps[0], *steps[4:]])

    def test_preexisting_review_and_stage(self):
        for state in ("STAGED", "PENDING_REVIEW", "REJECTED"):
            for v in (OLD, NEW):
                self.fail_at(0, status(state, v), "Existing")
                self.fail_at(3, status(state, v), "changed")

    def test_previous_public_is_never_confirmation(self):
        for v in (NEW, "2.1", "3"):
            self.fail_at(0, status(live=v), "strictly older")
            self.fail_at(5, status(live=v), "strictly older")
        self.fail_at(0, status(lastAsyncUploadState="SUCCEEDED"), "Recent upload")
        self.fail_at(0, status(warned=True), "policy")

    def test_wrong_target(self):
        config = dict(CWS_PUBLISHER_ID="mock-publisher", CWS_ITEM_ID=ITEM,
                      CWS_TARGET_SHA256=s.digest(NAME.encode()))
        self.assertEqual(s.target(config), NAME)
        for change in [dict(CWS_PUBLISHER_ID="other"), dict(CWS_ITEM_ID="b" * 32)]:
            with self.assertRaises(s.Stop):
                s.target(config | change)
        for i, step in enumerate(sequence()):
            for change in [dict(name="publishers/other/items/" + ITEM), dict(itemId="b" * 32)]:
                self.fail_at(i, step[2] | change, "publisher or item")

    def test_upload_failures(self):
        for state in ("FAILED", "UNKNOWN", "NOT_FOUND", None):
            self.fail_at(1, dict(IDENTITY, uploadState=state), "Upload failed")
            self.fail_at(2, status(lastAsyncUploadState=state), "Async upload failed")
        for v in (None, OLD):
            self.fail_at(1, dict(IDENTITY, uploadState="SUCCEEDED", crxVersion=v), "mismatch")
        self.fail_at(1, dict(IDENTITY, uploadState="IN_PROGRESS", crxVersion=OLD), "mismatch")

    def test_stale_and_mixed_channels(self):
        for state in ("STAGED", "PENDING_REVIEW"):
            stale = status(state, OLD)
            self.fail_at(5, stale, "stale")
            stale["submittedItemRevisionStatus"]["distributionChannels"].append({"crxVersion": NEW})
            self.fail_at(6, stale, "stale")
        self.fail_at(5, status(submittedItemRevisionStatus={"state": "STAGED"}), "missing")

    def test_review_errors(self):
        for state in ("REJECTED", "PUBLISHED", "PUBLISHED_TO_TESTERS", "UNKNOWN"):
            self.fail_at(4, dict(IDENTITY, state=state), "Submission rejected")
            self.fail_at(5, status(state), "Review rejected")

    def test_timeout_no_retry(self):
        steps = sequence()
        self.run_script(steps[:2] + [steps[2]] * s.POLLS, "Upload timed out")
        for poll in (steps[0], steps[5]):
            self.run_script(steps[:5] + [poll] * s.POLLS, "timeout")
        for index in (0, 1, 4, 5):
            self.fail_at(index, s.Stop("HTTP 503"), "503")

    def test_transport_no_redirect_or_response_leak(self):
        with patch.object(s.http.client, "HTTPSConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.read.return_value = b'{"error":"never-log"}'
            for code in (200, 302, 403, 429, 500):
                response.status = code
                with self.assertRaises(s.Stop) as failure:
                    s.request(PUBLISH, "synthetic", BODY)
                self.assertNotIn("never-log", str(failure.exception))
            self.assertEqual(connection.return_value.request.call_count, 5)

    def test_impersonation_contract(self):
        provider = "projects/123/locations/global/workloadIdentityPools/test/providers/github"
        account = "test@example.iam.gserviceaccount.com"
        runner = "https://mock.actions.githubusercontent.com/oidc?test=1"
        env = dict(GCP_WIF_PROVIDER=provider, GCP_SERVICE_ACCOUNT=account,
                   ACTIONS_ID_TOKEN_REQUEST_URL=runner, ACTIONS_ID_TOKEN_REQUEST_TOKEN="synthetic")
        calls = []

        def fake(url, token, body=None):
            calls.append((url, token, body))
            return [{"value": "example"}, {"access_token": "federated"}, {"accessToken": "scoped"}][len(calls)-1]

        self.assertEqual(s.access_token(env, fake), "scoped")
        self.assertEqual(calls[0], (runner + "&audience=" + s.quote("https://iam.googleapis.com/" + provider,
                                                                  safe=""), "synthetic", None))
        self.assertEqual(calls[1][:2], ("https://sts.googleapis.com/v1/token", None))
        self.assertEqual(calls[1][2]["audience"], "//iam.googleapis.com/" + provider)
        self.assertEqual(calls[1][2]["subjectToken"], "example")
        self.assertEqual(calls[2], ("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"
                                   + account + ":generateAccessToken", "federated",
                                   {"scope": ["https://www.googleapis.com/auth/chromewebstore"],
                                    "lifetime": "1200s"}))

    def test_bad_digest_before_parsing(self):
        with self.assertRaisesRegex(s.Stop, "SHA-256"):
            s.verify_zip(Path(__file__), "0" * 64, {})


class Notices(unittest.TestCase):
    """Synthetic byte fixtures exercise both gates without dependency installation."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sources = {}
        for i, (heading, relative) in enumerate(pack.NOTICES):
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            self.sources[path] = f"fixture {i}\r\nsecond line {i}\n".encode()
            path.write_bytes(self.sources[path])
        self.metadata = self.root / "extension/node_modules/zustand/package.json"
        self.metadata.write_text('{"name":"zustand","version":"5.0.8"}')
        self.expected = b"\n\n".join(
            f"=== {heading} ===\n\n".encode() + self.sources[self.root / relative]
            for heading, relative in pack.NOTICES
        )
        pin = patch.object(s, "LICENSE_SHA256", s.digest(self.expected))
        pin.start()
        self.addCleanup(pin.stop)

    def test_complete_sources_preserved(self):
        self.assertEqual(len(self.sources), 4)
        self.assertEqual(pack.assemble_notices(self.root), self.expected)
        self.metadata.write_text('{"name":"zustand","version":"5.0.9"}')
        with self.assertRaisesRegex(s.Stop, "Zustand"):
            pack.assemble_notices(self.root)

    def test_single_package_and_offline_dry_run(self):
        manifest = b'{"manifest_version":3,"version":"2.1.0"}'
        (self.root / "extension/manifest.json").write_bytes(manifest)
        dist = self.root / "extension/dist-release"
        for name in ("background.js", "src/welcome.html", "src/prism.min.js",
                     "src/prism-bash.min.js", "tab-capture.js", "tab-capture.html", "manifest.json"):
            path = dist / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(manifest if name == "manifest.json" else b"fixture")
        vendor = self.root / "extension/vendor/prism-1.29.0"
        for name in ("prism.min.js", "prism-bash.min.js"):
            (vendor / name).write_bytes(b"fixture")
        with contextlib.chdir(self.root), contextlib.redirect_stdout(io.StringIO()), \
             patch.dict(pack.os.environ, {"GITHUB_OUTPUT": "record"}, clear=True), \
             patch("socket.socket", side_effect=AssertionError("Network forbidden")):
            (vendor / "prism.min.js").write_bytes(b"other")
            with self.assertRaisesRegex(s.Stop, "PrismJS"):
                pack.package()
            self.assertFalse(Path("extension.zip").exists())
            (vendor / "prism.min.js").write_bytes(b"fixture")
            pack.package()
            data = Path("extension.zip").read_bytes()
            self.assertEqual(Path("record").read_text(), f"sha256={s.digest(data)}\n")
            with ZipFile(io.BytesIO(data)) as archive:
                self.assertEqual(archive.namelist().count("LICENSE.txt"), 1)
                self.assertEqual(archive.read("LICENSE.txt"), self.expected)
                self.assertEqual(archive.read("manifest.json"), manifest)
            with self.assertRaises(FileExistsError):
                pack.package()
            self.assertEqual(Path("extension.zip").read_bytes(), data)

    def test_missing_empty_corrupt_partial_source(self):
        for path, original in self.sources.items():
            for replacement in (None, b"", b" ", b"X" + original[1:], original[:-5]):
                with self.subTest(source=path.name, size=len(replacement or b"")):
                    if replacement is None:
                        path.unlink()
                    else:
                        path.write_bytes(replacement)
                    with self.assertRaises(s.Stop):
                        pack.assemble_notices(self.root)
                    path.write_bytes(original)

    def check_archive(self, notices):
        # Recalculate the OUTER digest to isolate the independent notice gate.
        archive = self.root / "fixture.zip"
        with ZipFile(archive, "w") as z:
            for name in ("background.js", "src/welcome.html", "src/prism.min.js",
                         "src/prism-bash.min.js", "tab-capture.js", "tab-capture.html",
                         "manifest.json", "LICENSE.txt"):
                if name == "LICENSE.txt" and notices is None:
                    continue
                path = self.root / "fixture"
                path.write_bytes(notices if name == "LICENSE.txt" else
                                 b'{"manifest_version":3,"version":"2.1.0"}')
                z.write(path, name)
        data = archive.read_bytes()
        self.assertEqual(s.verify_zip(archive, s.digest(data),
                                     {"manifest_version": 3, "version": NEW}), data)

    def test_publisher_missing_empty_corrupt_partial_notices(self):
        self.check_archive(self.expected)
        for bad in (None, b"", b"X" + self.expected[1:], self.expected[:-1],
                    *(self.expected.replace(raw, b"") for raw in self.sources.values())):
            with self.subTest(size=len(bad or b"")), self.assertRaisesRegex(s.Stop, "LICENSE"):
                self.check_archive(bad)


class Gate(unittest.TestCase):
    def setUp(self):
        sha = "a" * 40
        tag = "extension@" + NEW
        ref = "refs/tags/" + tag
        self.env = dict(GITHUB_REPOSITORY=s.REPO, GITHUB_SHA=sha, GITHUB_REF=ref,
                        GITHUB_EVENT_NAME="release", GITHUB_RUN_ATTEMPT="1", GITHUB_REF_PROTECTED="true",
                        GITHUB_WORKFLOW_SHA=sha, GITHUB_WORKFLOW_REF=f"{s.REPO}/{s.WORKFLOW}@{ref}")
        release = dict(tag_name=tag, draft=False, prerelease=False, id=1,
                       target_commitish="main", published_at="2026-01-01T00:00:00Z")
        self.event = dict(repository=dict(full_name=s.REPO, fork=False), action="published", release=release)
        self.live = {"releases/1": release.copy(), "git/ref/tags/" + tag: {"object": dict(type="commit", sha=sha)},
                     "git/ref/heads/main": {"object": dict(type="commit", sha=sha)}}

    def check(self, env=None, event=None, version=NEW):
        s.release_gate(env or self.env, event or self.event, {"version": version}, self.live.__getitem__)

    def test_release(self):
        self.check()
        self.live["git/tags/" + "b" * 40] = self.live["git/ref/tags/extension@" + NEW]
        self.live["git/ref/tags/extension@" + NEW] = {"object": dict(type="tag", sha="b" * 40)}
        self.check()

    def test_forks_pr_manual_ref_replay(self):
        for key, value in [("REPOSITORY", "fork/repo"), ("EVENT_NAME", "pull_request"),
                           ("EVENT_NAME", "workflow_dispatch"), ("REF", "refs/heads/main"),
                           ("REF_PROTECTED", "false"), ("RUN_ATTEMPT", "2"), ("WORKFLOW_SHA", "b" * 40)]:
            with self.assertRaises(s.Stop):
                self.check(env=self.env | {"GITHUB_" + key: value})
        with self.assertRaises(s.Stop):
            self.check(event=self.event | {"repository": dict(full_name=s.REPO, fork=True)})

    def test_wrong_manifest_or_tag(self):
        with self.assertRaises(s.Stop):
            self.check(version=OLD)
        for tag in ("v" + NEW, "extension@" + NEW + "-beta", "extension@$(false)", "extension@" + OLD):
            with self.assertRaises(s.Stop):
                self.check(event=self.event | {"release": self.event["release"] | {"tag_name": tag}})

    def test_moved_main_tag_and_withdrawn_release(self):
        for key in self.live:
            original = self.live[key]
            self.live[key] = dict(original, draft=True, object=dict(type="commit", sha="b" * 40))
            with self.assertRaises(s.Stop):
                self.check()
            self.live[key] = original

    def test_workflow_pin(self):
        workflow = Path(s.WORKFLOW).read_text()
        self.assertIn(s.digest(Path(s.__file__).read_bytes()) + "  $RUNNER_TEMP/stage.py", workflow)
        self.assertEqual(workflow.count("id-token: write"), 1)
        self.assertNotIn("checkout@", workflow.split("  publisher:")[1])


if __name__ == "__main__":
    unittest.main()
