import importlib.util
import pathlib
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import tempfile

spec = importlib.util.spec_from_file_location("gcc_audit", pathlib.Path(__file__).with_name("audit-gcc-source.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.installed = [
            {"binary": package, "binaryVersion": "13.2.0-6ubuntu1+26.1",
             "source": "gcc-mingw-w64", "sourceVersion": "26.1"}
            for package in module.CROSS_PACKAGES
        ]
        self.wrapper = {"version": "26.1", "buildDepends": "debhelper, gcc-13-source (>= 13.2)"}

    def test_exact_identity(self):
        self.assertEqual(module.gcc_identity(self.installed, self.wrapper), ("gcc-13", "13.2.0-6ubuntu1"))

    def test_different_runtime(self):
        self.installed[1]["binaryVersion"] = "13.2.0-7ubuntu1+26.1"
        with self.assertRaises(ValueError):
            module.gcc_identity(self.installed, self.wrapper)

    def test_missing_dependency(self):
        self.wrapper["buildDepends"] = "gcc-12-source"
        with self.assertRaises(ValueError):
            module.gcc_identity(self.installed, self.wrapper)

    def test_unrecognized_version(self):
        self.installed[0]["sourceVersion"] = "26.2"
        with self.assertRaises(ValueError):
            module.gcc_identity(self.installed, self.wrapper)

    def test_snapshot_discovery(self):
        publication = {"source_package_name": "gcc-13", "source_package_version": "13.2.0-6ubuntu1",
                       "distro_series_link": "https://api.launchpad.net/1.0/ubuntu/noble",
                       "pocket": "Release", "date_published": "2023-12-01T01:02:03+00:00"}
        unrelated = dict(publication, source_package_version="13.2.0-9ubuntu1")
        self.assertEqual(module.snapshot_ids([publication, unrelated], "gcc-13", "13.2.0-6ubuntu1"),
                         ["20231201T070203Z", "20231202T010203Z", "20231203T010203Z"])

    def test_snapshot_cleanup_after_failed_update(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module.subprocess, "run", side_effect=[SimpleNamespace(returncode=1), SimpleNamespace(returncode=0)]) as run:
            with self.assertRaises(RuntimeError):
                module.download_signed_snapshot("gcc-13", "13.2.0-6ubuntu1", ["20231029T160457Z"], pathlib.Path(tmp) / "source")
            self.assertEqual(run.call_args_list[1].args[0][:4], ["sudo", "chown", "-R", "--no-dereference"])
            self.assertTrue(run.call_args_list[1].kwargs["check"])

    def test_no_exact_snapshot(self):
        self.assertEqual(module.snapshot_ids([], "gcc-13", "13.2.0-6ubuntu1"), [])


if __name__ == "__main__":
    unittest.main()
