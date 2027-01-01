import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("runtime_source", pathlib.Path(__file__).with_name("verify-runtime-source.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.source = self.root / "sample.orig.tar.xz"
        self.source.write_bytes(b"source")
        self.dsc = self.root / "sample.dsc"
        self.entry = f" {module.digest(self.source)} 6 {self.source.name}"
        self.write()

    def write(self, entry=None, version="1.0-1"):
        self.dsc.write_text(f"Source: sample\nVersion: {version}\nBuild-Depends: gcc-13-source\nChecksums-Sha256:\n{entry or self.entry}\n")

    def test_exact(self):
        record = module.verify_dsc(self.root, "sample", "1.0-1")
        self.assertEqual(record["buildDepends"], "gcc-13-source")
        self.assertEqual(set(record["files"]), {self.source.name, self.dsc.name})

    def test_wrong_version(self):
        self.write(version="1.0-2")
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")

    def test_corruption(self):
        self.source.write_bytes(b"altered")
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")

    def test_missing(self):
        self.source.unlink()
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")

    def test_untracked(self):
        (self.root / "unknown").touch()
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")

    def test_traversal(self):
        self.write(self.entry.replace(self.source.name, "../sample.orig.tar.xz"))
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")

    def test_duplicate(self):
        self.write(self.entry + "\n" + self.entry)
        with self.assertRaises(ValueError):
            module.verify_dsc(self.root, "sample", "1.0-1")


if __name__ == "__main__":
    unittest.main()
