import copy
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("pair", pathlib.Path(__file__).with_name("verify-controlled-source-pair.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SourcePairTests(unittest.TestCase):
    def setUp(self):
        self.installed = [
            {"binary": package, "binaryVersion": "13.2.0-6ubuntu1+26.1", "source": "gcc-mingw-w64", "sourceVersion": "26.1"}
            for package in module.gcc.CROSS_PACKAGES
        ]
        self.wrap = {"source": "gcc-mingw-w64", "version": "26.1", "files": {"package.dsc": "a" * 64}, "buildDepends": "gcc-13-source"}
        self.controlled = {"approval": False, "installed": self.installed, "sources": [self.wrap]}
        self.audit = copy.deepcopy({"approval": False, "installed": self.installed, "wrapper": self.wrap,
                                    "gcc": {"source": "gcc-13", "version": "13.2.0-6ubuntu1"}})

    def test_match(self):
        module.compare_records(self.controlled, self.audit)

    def test_different_compiler(self):
        self.audit["installed"][0]["binaryVersion"] = "13.2.0-7ubuntu1+26.1"
        with self.assertRaises(ValueError):
            module.compare_records(self.controlled, self.audit)

    def test_different_wrapper(self):
        self.audit["wrapper"]["files"]["package.dsc"] = "b" * 64
        with self.assertRaises(ValueError):
            module.compare_records(self.controlled, self.audit)

    def test_different_source(self):
        self.audit["gcc"]["version"] = "13.2.0-7ubuntu1"
        with self.assertRaises(ValueError):
            module.compare_records(self.controlled, self.audit)

    def test_not_an_approval(self):
        self.audit["approval"] = True
        with self.assertRaises(ValueError):
            module.compare_records(self.controlled, self.audit)

    def test_complete_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source = root / "source.tar.xz"
            source.write_bytes(b"source")
            manifest = root / "gcc-audit.sha256"
            manifest.write_text(f"{module.runtime.digest(source)}  {source.name}\n")
            module.verify_tree(root, manifest)
            (root / "untracked").touch()
            with self.assertRaises(ValueError):
                module.verify_tree(root, manifest)


if __name__ == "__main__":
    unittest.main()
