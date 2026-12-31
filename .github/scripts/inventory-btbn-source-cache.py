#!/usr/bin/env python3
"""Inventory a checksum-verified upstream BtbN cache without extracting it."""
import hashlib
import json
import pathlib
import re
import sys
import tarfile
import zipfile

def sha(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()

def inventory(archive):
    files, links = {}, {}
    with zipfile.ZipFile(archive) as z:
        entries = [i for i in z.infolist() if not i.is_dir()]
        if len(entries) != 1 or pathlib.PurePosixPath(entries[0].filename).name != "cache.tar.gz":
            raise ValueError("Unexpected upstream artifact ZIP layout")
        with z.open(entries[0]) as stream, tarfile.open(fileobj=stream, mode="r|gz") as tar:
            for entry in tar:
                name = pathlib.PurePosixPath(entry.name)
                if name.is_absolute() or ".." in name.parts or name.parts[:-1] != (".cache", "downloads"):
                    raise ValueError(f"Unexpected cache entry: {entry.name}")
                key = name.name
                if key in files or key in links:
                    raise ValueError(f"Duplicate cache entry: {key}")
                if entry.issym():
                    if not re.fullmatch(r"[A-Za-z0-9_.+-]+_[a-f0-9]{64}\.tar\.xz", entry.linkname):
                        raise ValueError(f"Unexpected cache link: {key}")
                    links[key] = entry.linkname
                elif entry.isfile():
                    if not re.fullmatch(r"[A-Za-z0-9_.+-]+_[a-f0-9]{64}\.tar\.xz", key):
                        raise ValueError(f"Unexpected source archive: {key}")
                    with tar.extractfile(entry) as source:
                        files[key] = {"bytes": entry.size, "sha256": sha(source)}
                else:
                    raise ValueError(f"Unexpected tar entry type: {key}")
    if not files or not links:
        raise ValueError("Empty source cache")
    for name, target in links.items():
        if not name.endswith(".tar.xz") or target not in files or not target.startswith(name[:-7] + "_"):
            raise ValueError(f"Missing or mismatched source archive for {name}")
    return {"schema": 1, "archiveCount": len(files), "archives": files, "stageLinks": links}

if __name__ == "__main__":
    report = inventory(sys.argv[1])
    pathlib.Path(sys.argv[2]).write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Inventoried {report['archiveCount']} dependency archives; this is evidence, not approval.")
