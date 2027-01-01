#!/usr/bin/env python3
"""Retrieve the GCC source underlying the installed MinGW compiler.

This is review evidence, not a media approval. Historical APT repository signatures
and exact source control checksums remain mandatory.
"""
import argparse
import datetime as dt
import importlib.util
import json
import os
import shutil
import pathlib
import re
import subprocess
import tempfile
import urllib.parse
import urllib.request

spec = importlib.util.spec_from_file_location("runtime_source", pathlib.Path(__file__).with_name("verify-runtime-source.py"))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)

CROSS_PACKAGES = runtime.RUNTIME_PACKAGES[:3]


def gcc_identity(installed, wrapper):
    if len(installed) != len(CROSS_PACKAGES) or {p["binary"] for p in installed} != set(CROSS_PACKAGES):
        raise ValueError("Incomplete compiler package identity")
    versions = {p["binaryVersion"] for p in installed}
    if len(versions) != 1 or any(p["source"] != "gcc-mingw-w64" or p["sourceVersion"] != wrapper["version"] for p in installed):
        raise ValueError("Inconsistent compiler package versions")
    full = versions.pop()
    suffix = "+" + wrapper["version"]
    if not full.endswith(suffix):
        raise ValueError("Unrecognized compiler version encoding")
    gcc_version = full[:-len(suffix)]
    major = re.fullmatch(r"(?:[0-9]+:)?([0-9]+)\.[0-9]+\.[0-9]+[-+~.0-9A-Za-z]*", gcc_version)
    if not major:
        raise ValueError("Unrecognized underlying GCC version")
    name = "gcc-" + major[1]
    if not re.search(r"(?<![\w-])" + re.escape(name) + r"-source(?![\w-])", wrapper["buildDepends"]):
        raise ValueError("Wrapper source package does not declare the expected GCC source dependency")
    return name, gcc_version


def snapshot_ids(publications, name, version):
    times = set()
    for entry in publications:
        if entry.get("source_package_name") != name or entry.get("source_package_version") != version:
            continue
        if not str(entry.get("distro_series_link", "")).endswith("/ubuntu/noble") or entry.get("pocket") != "Release":
            continue
        value = entry.get("date_published")
        if not value:
            continue
        published = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if published.tzinfo is None:
            continue
        for hours in (6, 24, 48):
            times.add((published + dt.timedelta(hours=hours)).astimezone(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    return sorted(times)


def get_publications(name, version):
    query = urllib.parse.urlencode({
        "ws.op": "getPublishedSources", "source_name": name, "version": version,
        "exact_match": "true", "distro_series": "https://api.launchpad.net/1.0/ubuntu/noble",
        "ws.size": 100,
    })
    url = "https://api.launchpad.net/1.0/ubuntu/+archive/primary?" + query
    with urllib.request.urlopen(url, timeout=40) as response:
        data = json.load(response)
    if data.get("next_collection_link"):
        raise ValueError("Incomplete publication history; narrow the query")
    return data


def download_signed_snapshot(name, version, snapshots, destination):
    # Publication metadata locates a snapshot only; apt verifies Ubuntu's signed
    # Release and Sources indexes independently. Never use untrusted archives.
    for snapshot in snapshots:
        if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", snapshot):
            raise ValueError("Invalid snapshot timestamp")
        with tempfile.TemporaryDirectory(prefix="nodecast-gcc-") as tmp:
            root = pathlib.Path(tmp)
            root.chmod(0o755)
            lists = root / "lists"
            lists.mkdir()
            sources = root / "sources.list"
            sources.write_text(
                "deb-src [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] "
                f"https://snapshot.ubuntu.com/ubuntu/{snapshot}/ noble main universe\n"
            )
            opts = [
                "-o", f"Dir::Etc::sourcelist={sources}",
                "-o", "Dir::Etc::sourceparts=-",
                "-o", f"Dir::State::lists={lists}",
                "-o", "Acquire::Check-Valid-Until=false",
                "-o", "Acquire::Retries=2",
            ]
            try:
                if subprocess.run(["sudo", "apt-get", *opts, "update"]).returncode:
                    continue
                downloaded = root / "download"
                downloaded.mkdir()
                if subprocess.run(["apt-get", *opts, "source", "--download-only", name + "=" + version], cwd=downloaded).returncode:
                    continue
                record = runtime.verify_dsc(downloaded, name, version)
                destination.mkdir()
                for item in downloaded.iterdir():
                    shutil.copyfile(item, destination / item.name)
                return snapshot, record
            finally:
                # apt update creates root/_apt-owned list state even on failure.
                # Restore ownership of only this isolated temporary list directory
                # before TemporaryDirectory removes it. Signature checks are unchanged.
                subprocess.run(["sudo", "chown", "-R", "--no-dereference",
                                f"{os.getuid()}:{os.getgid()}", str(lists)], check=True)
    raise RuntimeError("Exact GCC source not found in signed historical snapshots")


def main(output):
    output.mkdir(parents=True, exist_ok=False)
    installed = [runtime.installed_package(p) for p in CROSS_PACKAGES]
    wrapper_version = installed[0]["sourceVersion"]
    wrapper_folder = output / "wrapper-source"
    wrapper_folder.mkdir()
    subprocess.run(["apt-get", "source", "--download-only", "gcc-mingw-w64=" + wrapper_version], cwd=wrapper_folder, check=True)
    wrapper = runtime.verify_dsc(wrapper_folder, "gcc-mingw-w64", wrapper_version)
    name, version = gcc_identity(installed, wrapper)
    publications = get_publications(name, version)
    (output / "publication-history.json").write_text(json.dumps(publications, indent=2) + "\n")
    snapshots = snapshot_ids(publications["entries"], name, version)
    if not snapshots:
        raise RuntimeError("Exact source publication history is missing")
    snapshot, record = download_signed_snapshot(name, version, snapshots, output / "gcc-source")
    audit = {
        "schema": 1, "approval": False, "installed": installed,
        "wrapper": wrapper, "gcc": record, "snapshot": snapshot,
        "reviewRequired": "Compare compiler identity with the controlled binary run, inspect wrapper build rules and runtime notices; do not infer approval."
    }
    (output / "gcc-source-audit.json").write_text(json.dumps(audit, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=pathlib.Path)
    main(parser.parse_args().output)
