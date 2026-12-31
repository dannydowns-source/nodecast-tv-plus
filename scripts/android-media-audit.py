"""Fail closed on native code in the Android distribution pending exact review."""
import hashlib
import json
import pathlib
import sys
import zipfile

apk, report = map(pathlib.Path, sys.argv[1:3])
found = []
with zipfile.ZipFile(apk) as archive:
    for member in archive.infolist():
        if member.is_dir():
            continue
        name = member.filename.lower()
        with archive.open(member) as stream:
            magic = stream.read(4)
            if magic == b'\x7fELF' or name.endswith('.so') or 'ffmpeg' in name or 'ffprobe' in name:
                digest = hashlib.sha256(magic)
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(block)
                found.append({'path': member.filename, 'sha256': digest.hexdigest()})
report.write_text(json.dumps({'schema': 1, 'apk_sha256': hashlib.sha256(apk.read_bytes()).hexdigest(), 'native_candidates': found}, indent=2) + '\n', encoding='utf-8')
if found:
    sys.exit('Android audit blocked: native or media-tool payload requires review.')
print('Android audit: no native or named media-tool payload detected.')
