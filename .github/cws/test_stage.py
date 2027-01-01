"""Synthetic v2 fixtures. No server, network, runner credentials or token exchange."""
import contextlib
import io
import json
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
        (STATUS, None, done),
        (STATUS, None, dict(done, submittedItemRevisionStatus=revision("PENDING_REVIEW", new))),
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
                if v == OLD or state == "REJECTED":
                    self.fail_at(0, status(state, v), "Existing")
                self.fail_at(3, status(state, v), "changed")

    def test_same_version_already_in_store_is_done(self):
        for done in (status("STAGED"), status("PENDING_REVIEW"), status(live=NEW)):
            self.run_script([(STATUS, None, done)])

    def test_previous_public_is_never_confirmation(self):
        for v in (NEW, "2.1", "3"):
            if v != NEW:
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
        self.run_script(steps[:5] + [steps[0]] * s.POLLS, "timeout")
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

    def test_store_reason_without_credentials(self):
        reason = {"error": {"code": 400, "status": "FAILED_PRECONDITION", "message": "Privacy tab\n::error:: synthetic",
                            "details": [{"reason": "MISSING_JUSTIFICATION"},
                                        {"fieldViolations": [{"description": "Bearer abc.def"}]}]}}
        with patch.object(s.http.client, "HTTPSConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 400
            response.read.return_value = json.dumps(reason).encode()
            with self.assertRaises(s.Stop) as failure:
                s.request(PUBLISH, "synthetic", BODY)
            text = str(failure.exception)
            for part in ("HTTP 400", "FAILED_PRECONDITION", "Privacy tab", "MISSING_JUSTIFICATION"):
                self.assertIn(part, text)
            for part in ("synthetic", "abc.def", "\n", "::"):
                self.assertNotIn(part, text)
            with self.assertRaises(s.Stop) as failure:
                s.request("https://sts.googleapis.com/v1/token", None, {})
            self.assertNotIn("Privacy", str(failure.exception))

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
        self.sources = {self.root / name: f"fixture {name}\r\nsecond line\n".encode() for name in pack.NOTICES}
        for path, data in self.sources.items():
            path.write_bytes(data)
        self.expected = b"\n".join(self.sources.values())
        pin = patch.object(s, "LICENSE_SHA256", s.digest(self.expected))
        pin.start()
        self.addCleanup(pin.stop)

    def test_single_package_and_offline_dry_run(self):
        manifest = b'{"manifest_version":3,"version":"2.1.0","permissions":["tabs"]}'
        (self.root / "extension").mkdir()
        (self.root / "extension/manifest.json").write_bytes(manifest)
        for name in s.FILES - {"LICENSE.txt"}:
            path = self.root / "extension/dist-release" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(manifest if name == "manifest.json" else b"fixture")
        with contextlib.chdir(self.root), contextlib.redirect_stdout(io.StringIO()), \
             patch.dict(pack.os.environ, {"GITHUB_OUTPUT": "record"}, clear=True), \
             patch("socket.socket", side_effect=AssertionError("Network forbidden")):
            pack.package()
            data = Path("extension.zip").read_bytes()
            self.assertEqual(Path("record").read_text(), f"sha256={s.digest(data)}\n")
            with ZipFile(io.BytesIO(data)) as archive:
                self.assertEqual(sorted(archive.namelist()), sorted(s.FILES))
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

    def check_archive(self, notices, drop=(), extra=(), **change):
        # Recalculate the OUTER digest to isolate the independent gates.
        manifest = {"manifest_version": 3, "version": NEW, "permissions": ["tabs"]} | change
        path = self.root / "fixture.zip"
        with ZipFile(path, "w") as z:
            for name in [*sorted(s.FILES - set(drop)), *extra]:
                if name == "LICENSE.txt" and notices is None:
                    continue
                source = self.root / "fixture"
                source.write_bytes(notices if name == "LICENSE.txt" else s.json.dumps(manifest).encode())
                z.write(source, name)
        data = path.read_bytes()
        self.assertEqual(s.verify_zip(path, s.digest(data), manifest), data)

    def test_publisher_missing_empty_corrupt_partial_notices(self):
        self.check_archive(self.expected)
        for bad in (None, b"", b"X" + self.expected[1:], self.expected[:-1],
                    *(self.expected.replace(raw, b"") for raw in self.sources.values())):
            with self.subTest(size=len(bad or b"")), self.assertRaisesRegex(s.Stop, "LICENSE"):
                self.check_archive(bad)

    def test_exact_files_and_permissions(self):
        for name in s.FILES - {"LICENSE.txt"}:
            with self.assertRaisesRegex(s.Stop, "Incomplete"):
                self.check_archive(self.expected, drop=[name])
        for name in ("tab-capture.js", "src/prism.min.js", "assets/extra.js", "icons/icon-red-16.png"):
            with self.assertRaisesRegex(s.Stop, "Unexpected ZIP"):
                self.check_archive(self.expected, extra=[name])
        for change in (dict(permissions=["tabs", "debugger"]), dict(host_permissions=["*://*/*"]),
                       dict(permissions=["tabs", "nativeMessaging"]),
                       dict(optional_permissions=["history"]), dict(content_scripts=[])):
            with self.assertRaisesRegex(s.Stop, "permission"):
                self.check_archive(self.expected, **change)


class Release(unittest.TestCase):
    LIVE = {"publishType": "DEFAULT_PUBLISH", "blockOnWarnings": True}

    def run_script(self, steps, error=None):
        mock = Script(steps)
        with contextlib.redirect_stdout(io.StringIO()), \
             self.assertRaisesRegex(s.Stop, error) if error else contextlib.nullcontext():
            s.release(mock, lambda _: None, NAME, NEW)
        mock.complete()

    def test_staged_version_goes_public(self):
        staged = (STATUS, None, status("STAGED"))
        sent = (PUBLISH, self.LIVE, dict(IDENTITY, state="PUBLISHED"))
        self.run_script([staged, sent, staged, (STATUS, None, status(live=NEW))])
        self.run_script([staged, sent] + [staged] * s.POLLS, "timeout")

    def test_already_public_is_done(self):
        self.run_script([(STATUS, None, status(live=NEW))])

    def test_only_an_approved_exact_version(self):
        for state in (status(), status("PENDING_REVIEW"), status("REJECTED"), status("STAGED", OLD),
                      status("STAGED", "2.2.0")):
            self.run_script([(STATUS, None, state)], "not approved")
        self.run_script([(STATUS, None, status("STAGED", warned=True))], "policy")
        self.run_script([(STATUS, None, status("STAGED") | {"itemId": "b" * 32})], "publisher or item")

    def test_a_new_review_is_never_success(self):
        self.run_script([(STATUS, None, status("STAGED")), (PUBLISH, self.LIVE, dict(IDENTITY)),
                         (STATUS, None, status("PENDING_REVIEW"))], "Unexpected review")
        self.run_script([(STATUS, None, status("STAGED")), (PUBLISH, self.LIVE, s.Stop("HTTP 503"))], "503")


class Gate(unittest.TestCase):
    sha, before, tip = "a" * 40, "b" * 40, "c" * 40

    def setUp(self):
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        self.env = dict(GITHUB_REPOSITORY=s.REPO, GITHUB_SHA=self.sha, GITHUB_REF=s.MAIN,
                        GITHUB_EVENT_NAME="push", GITHUB_REF_PROTECTED="true", GITHUB_WORKFLOW_SHA=self.sha,
                        GITHUB_WORKFLOW_REF=f"{s.REPO}/{s.WORKFLOW}@{s.MAIN}")
        self.event = dict(repository=dict(full_name=s.REPO, fork=False), ref=s.MAIN, before=self.before,
                          after=self.sha, created=False, deleted=False, forced=False)
        self.live = {"git/ref/heads/main": {"object": {"sha": self.sha}}}
        self.versions = {self.before: OLD, self.tip: NEW}

    def check(self, env=None, event=None, version=NEW):
        return s.push_gate(env or self.env, event or self.event, {"version": version}, self.live.__getitem__,
                           lambda revision: {"version": self.versions[revision]})

    def test_only_a_higher_version_is_submitted(self):
        self.assertTrue(self.check())
        for version in (OLD, "0.9"):
            self.assertFalse(self.check(version=version))

    def check_release(self, now=NEW, before=None, tip=NEW, env=None, event=None):
        named = {self.sha: now, self.before: before, self.tip: tip}
        return s.release_gate(env or self.env, event or self.event, {"version": NEW},
                              self.live.__getitem__, named.__getitem__)

    def test_only_the_version_on_main_is_published(self):
        self.assertTrue(self.check_release())
        self.assertTrue(self.check_release(before=OLD))
        self.assertFalse(self.check_release(before=NEW))
        self.assertFalse(self.check_release(now=None))
        for other in (OLD, "2.2.0"):
            with self.assertRaisesRegex(s.Stop, "must name"):
                self.check_release(now=other)
        for env in (dict(GITHUB_REF="refs/heads/other"), dict(GITHUB_EVENT_NAME="workflow_dispatch"),
                    dict(GITHUB_REPOSITORY="fork/repo")):
            with self.assertRaises(s.Stop):
                self.check_release(env=self.env | env)
        with self.assertRaises(s.Stop):
            self.check_release(event=self.event | dict(forced=True))
        self.live["git/ref/heads/main"] = {"object": {"sha": self.tip}}
        self.live[f"compare/{self.sha}...{self.tip}"] = {"status": "ahead"}
        self.assertTrue(self.check_release())
        self.assertFalse(self.check_release(tip="2.2.0"))

    def test_forks_pr_manual_tags_and_rewrites(self):
        for key, value in [("REPOSITORY", "fork/repo"), ("EVENT_NAME", "pull_request"),
                           ("EVENT_NAME", "pull_request_target"), ("EVENT_NAME", "workflow_dispatch"),
                           ("EVENT_NAME", "release"), ("REF", "refs/heads/other"),
                           ("REF", "refs/tags/extension@" + NEW), ("REF_PROTECTED", "false"),
                           ("SHA", "d" * 40), ("WORKFLOW_SHA", "d" * 40),
                           ("WORKFLOW_REF", f"{s.REPO}/{s.WORKFLOW}@refs/heads/other")]:
            with self.subTest(key=key, value=value), self.assertRaises(s.Stop):
                self.check(env=self.env | {"GITHUB_" + key: value})
        for change in (dict(repository=dict(full_name=s.REPO, fork=True)), dict(ref="refs/heads/other"),
                       dict(created=True), dict(deleted=True), dict(forced=True), dict(after="d" * 40),
                       dict(before="nonsense")):
            with self.subTest(change=change), self.assertRaises(s.Stop):
                self.check(event=self.event | change)

    def test_main_moved_on(self):
        self.live["git/ref/heads/main"] = {"object": {"sha": self.tip}}
        compare = f"compare/{self.sha}...{self.tip}"
        self.live[compare] = {"status": "ahead"}
        self.assertTrue(self.check())
        self.versions[self.tip] = "2.2.0"
        self.assertFalse(self.check())
        for state in ("behind", "diverged"):
            self.live[compare] = {"status": state}
            with self.assertRaises(s.Stop):
                self.check()

    def test_repository_manifest_and_notices(self):
        manifest = s.load_manifest(Path("extension/manifest.json").read_bytes())
        s.verify_permissions(manifest)
        self.assertEqual(s.digest(pack.assemble_notices(Path("."))), s.LICENSE_SHA256)

    def test_workflow_pin_and_triggers(self):
        workflow = Path(s.WORKFLOW).read_text()
        self.assertIn(s.digest(Path(s.__file__).read_bytes()) + "  $RUNNER_TEMP/stage.py", workflow)
        self.assertEqual(workflow.count(s.digest(Path(s.__file__).read_bytes())), 2)
        self.assertEqual(workflow.count("id-token: write"), 2)
        self.assertNotIn("checkout@", workflow.split("  publisher:")[1])
        self.assertNotIn("pull_request", workflow)
        self.assertNotIn("secrets.", workflow)


if __name__ == "__main__":
    unittest.main()
