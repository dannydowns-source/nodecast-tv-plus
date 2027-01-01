import copy
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("provenance", pathlib.Path(__file__).with_name("controlled-installer-provenance.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.pin = {"schema": 1, "platform": "win32-x64", "pairId": "nodecast-controlled-test",
                    "controlledMedia": {"media": {"id": 1, "commit": "a"*40}, "gcc": {"id": 2, "commit": "b"*40}, "review": {"id": 3, "commit": "c"*40}}}
        self.approvals = {"schema": 1, "approvals": [
            {"kind": k, "pairId": self.pin["pairId"], "source": "managed", "platform": "win32-x64"} for k in ("ffmpeg", "ffprobe")]}
        self.repo = "owner/repo"
        self.run = {"id": 1, "head_sha": "a"*40, "head_branch": module.BRANCH,
                    "path": module.WORKFLOWS["media"][0], "status": "completed",
                    "head_repository": {"full_name": self.repo}, "conclusion": "failure"}
        self.jobs = {"total_count": 4, "jobs": [
            {"name": n, "status": "completed", "conclusion": "success"} for n in ("compile", "source-integrity", "windows-test")]}
        self.jobs["jobs"].append({"name": "installer-candidate", "status": "completed", "conclusion": "failure"})

    def test_no_pin(self):
        self.assertIsNone(module.selection({"schema": 1}, self.approvals))

    def test_no_approval(self):
        self.assertIsNone(module.selection(self.pin, {"schema": 1, "approvals": []}))

    def test_review_pin(self):
        self.assertEqual(module.selection(self.pin, self.approvals), self.pin["controlledMedia"])

    def test_tested_binary_jobs(self):
        module.verify_run("media", self.pin["controlledMedia"]["media"], self.run, self.jobs, self.repo)

    def test_wrong_commit(self):
        self.run["head_sha"] = "b"*40
        with self.assertRaises(ValueError):
            module.verify_run("media", self.pin["controlledMedia"]["media"], self.run, self.jobs, self.repo)

    def test_failed_windows_media(self):
        self.jobs["jobs"][2]["conclusion"] = "failure"
        with self.assertRaises(ValueError):
            module.verify_run("media", self.pin["controlledMedia"]["media"], self.run, self.jobs, self.repo)

    def test_replacement_source_review_required(self):
        del self.pin["controlledMedia"]["review"]
        with self.assertRaises(ValueError):
            module.selection(self.pin, self.approvals)

    def test_binding(self):
        binding = {"schema": 1, "approval": False, "pairId": self.pin["pairId"],
                   "media": self.pin["controlledMedia"]["media"], "gcc": self.pin["controlledMedia"]["gcc"],
                   "sourceManifest": "d"*64, "gccManifest": "e"*64,
                   "binaries": {"ffmpeg": "a"*64, "ffprobe": "b"*64}}
        module.verify_binding(self.pin, binding)
        binding["media"] = {"id": 99, "commit": "a"*40}
        with self.assertRaises(ValueError):
            module.verify_binding(self.pin, binding)

    def test_incomplete_jobs(self):
        self.jobs["total_count"] = 5
        with self.assertRaises(ValueError):
            module.verify_run("media", self.pin["controlledMedia"]["media"], self.run, self.jobs, self.repo)


if __name__ == "__main__":
    unittest.main()
