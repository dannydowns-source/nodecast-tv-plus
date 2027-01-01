#!/usr/bin/env python3
"""Capture exact installed runtime package source for review; never approve binaries."""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import tempfile

PACKAGE = re.compile(r"[a-z0-9][a-z0-9+.-]+")
VERSION = re.compile(r"[A-Za-z0-9.+:~_-]+")
FILENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9.+_~-]*")
RUNTIME_PACKAGES = (
    "gcc-mingw-w64-x86-64-posix",
    "gcc-mingw-w64-x86-64-posix-runtime",
    "g++-mingw-w64-x86-64-posix",
    "mingw-w64-x86-64-dev",
    "mingw-w64-common",
)


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def source_fields(text):
    fields = {}
    active = None
    for line in text.splitlines():
        if line.startswith("-----BEGIN PGP SIGNATURE-----"):
            break
        if line.startswith((" ", "\t")) and active:
            fields[active] += "\n" + line.strip()
        elif re.match(r"^[A-Za-z][A-Za-z0-9-]*:", line):
            key, value = line.split(":", 1)
            if key in fields:
                raise ValueError("Duplicate control field: " + key)
            active = key
            fields[key] = value.strip()
        else:
            active = None
    return fields


def verify_dsc(directory, package, version):
    files = list(directory.iterdir())
    dscs = [file for file in files if file.suffix == ".dsc"]
    if len(dscs) != 1:
        raise ValueError("Exactly one source control file required")
    dsc = dscs[0]
    fields = source_fields(dsc.read_text())
    if fields.get("Source") != package or fields.get("Version") != version:
        raise ValueError("Source identity differs from installed package")
    expected = {dsc.name}
    entries = fields.get("Checksums-Sha256", "").splitlines()
    for line in filter(None, entries):
        parts = line.split()
        if len(parts) != 3:
            raise ValueError("Invalid source checksum entry")
        sha, size, name = parts
        if not re.fullmatch(r"[a-f0-9]{64}", sha) or not size.isdecimal() or not FILENAME.fullmatch(name) or name in expected:
            raise ValueError("Unsafe or duplicate source entry")
        path = directory / name
        if not path.is_file() or path.is_symlink() or path.stat().st_size != int(size) or digest(path) != sha:
            raise ValueError("Source file missing or corrupted: " + name)
        expected.add(name)
    if len(expected) < 2 or expected != {file.name for file in files} or any(not file.is_file() or file.is_symlink() for file in files):
        raise ValueError("Incomplete or unexpected source files")
    return {
        "source": package,
        "version": version,
        "files": {file.name: digest(file) for file in sorted(files)},
        "buildDepends": fields.get("Build-Depends", ""),
    }


def installed_package(package):
    identity = command("dpkg-query", "-W", "-f=${Package}\t${Version}\t${source:Package}\t${source:Version}", package).split("\t")
    if len(identity) != 4 or identity[0] != package or not PACKAGE.fullmatch(identity[2]) or not VERSION.fullmatch(identity[3]):
        raise ValueError("Unresolved installed package: " + package)
    return dict(zip(("binary", "binaryVersion", "source", "sourceVersion"), identity))


def collect(destination):
    destination.mkdir(parents=True, exist_ok=False)
    installed = [installed_package(package) for package in RUNTIME_PACKAGES]
    sources = []
    for index, (package, version) in enumerate(sorted({(p["source"], p["sourceVersion"]) for p in installed})):
        # apt-get validates source downloads against signed repository metadata.
        folder = destination / ("source-%02d" % index)
        folder.mkdir()
        subprocess.run(["apt-get", "source", "--download-only", package + "=" + version], cwd=folder, check=True)
        record = verify_dsc(folder, package, version)
        record["directory"] = folder.name
        sources.append(record)
    inventory = {"schema": 1, "installed": installed, "sources": sources,
                 "approval": False,
                 "reviewRequired": "Verify transitive compiler sources (including GCC source build dependencies), actual linked runtime notices and exact binary approval independently."}
    (destination / "runtime-source-inventory.json").write_text(json.dumps(inventory, indent=2) + "\n")


def verify_manifest(root, manifest):
    seen = set()
    for line in manifest.read_text().splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9_.+~-]+(?:/[A-Za-z0-9_.+~-]+)*)", line)
        if not match:
            raise ValueError("Malformed source manifest")
        sha, name = match.groups()
        if any(part in (".", "..") for part in name.split("/")) or name in seen:
            raise ValueError("Unsafe or duplicate manifest path")
        path = root / name
        if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root.resolve()) or digest(path) != sha:
            raise ValueError("Source manifest mismatch: " + name)
        seen.add(name)
    if seen != {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}:
        raise ValueError("Source manifest incomplete")
    pins = json.loads((root / "controlled-media-sources.json").read_text())
    required = {"controlled-media-sources.json", "build-controlled-media.sh", "toolchain.cmake", "x265.patch", "verify-runtime-source.py", "runtime/runtime-source-inventory.json"}
    for name in ("ffmpeg", "x264", "x265"):
        commit = pins["sources"][name]["commit"]
        if not re.fullmatch(r"[a-f0-9]{40}", commit):
            raise ValueError("Invalid source commit")
        required.add(f"{name}-{commit}.tar.gz")
    if not required <= seen:
        raise ValueError("Required corresponding source files missing")
    runtime = root / "runtime"
    inventory = json.loads((runtime / "runtime-source-inventory.json").read_text())
    installed = inventory["installed"]
    if inventory["schema"] != 1 or inventory["approval"] is not False or len(installed) != len(RUNTIME_PACKAGES) or {p["binary"] for p in installed} != set(RUNTIME_PACKAGES):
        raise ValueError("Invalid runtime inventory")
    expected = {(p["source"], p["sourceVersion"]) for p in installed}
    verified = set()
    for record in inventory["sources"]:
        directory = record["directory"]
        if not re.fullmatch(r"source-[0-9]{2}", directory):
            raise ValueError("Unsafe source directory")
        actual = verify_dsc(runtime / directory, record["source"], record["version"])
        if any(record[key] != value for key, value in actual.items()):
            raise ValueError("Runtime source evidence differs from control file")
        identity = (record["source"], record["version"])
        if identity in verified:
            raise ValueError("Duplicate runtime source record")
        verified.add(identity)
    if expected != verified:
        raise ValueError("Exact runtime source coverage incomplete")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("collect", "verify"))
    parser.add_argument("directory", type=pathlib.Path)
    parser.add_argument("manifest", type=pathlib.Path, nargs="?")
    args = parser.parse_args()
    if args.mode == "collect":
        collect(args.directory)
    else:
        if args.manifest is None:
            parser.error("verify requires a manifest")
        verify_manifest(args.directory, args.manifest)
        print("Exact captured package sources verified; transitive source and licensing review remain mandatory.")
