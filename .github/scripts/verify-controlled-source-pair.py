#!/usr/bin/env python3
"""Bind a separate GCC source audit to the exact controlled-media source bundle."""
import argparse
import importlib.util
import json
import pathlib
import re

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, pathlib.Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

runtime = load("runtime", "verify-runtime-source.py")
gcc = load("gcc", "audit-gcc-source.py")


def verify_tree(root, manifest):
    seen = set()
    for line in manifest.read_text().splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9_.+~-]+(?:/[A-Za-z0-9_.+~-]+)*)", line)
        if not match:
            raise ValueError("Malformed GCC evidence manifest")
        sha, name = match.groups()
        if any(part in (".", "..") for part in name.split("/")) or name in seen:
            raise ValueError("Unsafe or duplicate GCC evidence path")
        file = root / name
        if file.is_symlink() or not file.is_file() or not file.resolve().is_relative_to(root.resolve()) or runtime.digest(file) != sha:
            raise ValueError("GCC evidence hash mismatch: " + name)
        seen.add(name)
    actual = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
    if seen != actual - {manifest.relative_to(root).as_posix()}:
        raise ValueError("GCC evidence manifest does not cover complete source tree")


def compare_records(controlled, audit):
    if controlled.get("approval") is not False or audit.get("approval") is not False:
        raise ValueError("Candidate source evidence must not assert approval")
    actual = [p for p in controlled["installed"] if p["binary"] in gcc.CROSS_PACKAGES]
    if sorted(actual, key=lambda p: p["binary"]) != sorted(audit["installed"], key=lambda p: p["binary"]):
        raise ValueError("GCC audit used a different installed compiler/runtime")
    wrapper = audit["wrapper"]
    matches = [p for p in controlled["sources"] if p["source"] == wrapper["source"] and p["version"] == wrapper["version"]]
    if len(matches) != 1 or matches[0]["files"] != wrapper["files"]:
        raise ValueError("GCC wrapper source archive differs from compiled candidate")
    name, version = gcc.gcc_identity(actual, wrapper)
    if audit["gcc"]["source"] != name or audit["gcc"]["version"] != version:
        raise ValueError("Underlying GCC source version differs from compiled candidate")


def verify(source, manifest, gcc_directory):
    runtime.verify_manifest(source, manifest)
    verify_tree(gcc_directory, gcc_directory / "gcc-audit.sha256")
    control = json.loads((source / "runtime/runtime-source-inventory.json").read_text())
    audit = json.loads((gcc_directory / "gcc-source-audit.json").read_text())
    compare_records(control, audit)
    for name, record in (("wrapper-source", audit["wrapper"]), ("gcc-source", audit["gcc"])):
        if runtime.verify_dsc(gcc_directory / name, record["source"], record["version"]) != record:
            raise ValueError("GCC source record does not match source package")
    for name in ("COPYING3", "COPYING.RUNTIME", "gcc-source-package-copyright.txt", "mingw-wrapper-copyright.txt"):
        file = gcc_directory / "notices" / name
        if not file.is_file() or not file.stat().st_size:
            raise ValueError("Missing runtime license notice: " + name)
    print("Controlled media and exact compiler source evidence match; approval gate still required.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=pathlib.Path)
    parser.add_argument("manifest", type=pathlib.Path)
    parser.add_argument("gcc", type=pathlib.Path)
    args = parser.parse_args()
    verify(args.source, args.manifest, args.gcc)
