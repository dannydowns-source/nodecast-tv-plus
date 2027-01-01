#!/usr/bin/env python3
"""Select exact reviewed CI artifacts; do not rebuild or approve them."""
import argparse
import json
import os
import pathlib
import re

BRANCH = "nodecast-enhanced/build-301-release-compliance-staging"
WORKFLOWS = {
    "media": (".github/workflows/build-301-controlled-media.yml", {"compile", "source-integrity", "windows-test"}),
    "gcc": (".github/workflows/build-301-gcc-source.yml", {"gcc-source"}),
}


def selection(pin, manifest):
    if "controlledMedia" not in pin:
        return None
    if pin.get("schema") != 1 or pin.get("platform") != "win32-x64" or not re.fullmatch(r"nodecast-controlled-[A-Za-z0-9.-]+", pin.get("pairId", "")):
        raise ValueError("Invalid controlled distribution pin")
    refs = pin["controlledMedia"]
    if set(refs) != set(WORKFLOWS):
        raise ValueError("Exactly two input workflow runs required")
    for ref in refs.values():
        if set(ref) != {"id", "commit"} or type(ref["id"]) is not int or ref["id"] <= 0 or not re.fullmatch(r"[a-f0-9]{40}", ref["commit"]):
            raise ValueError("Invalid immutable workflow provenance")
    if refs["media"]["id"] == refs["gcc"]["id"]:
        raise ValueError("Input workflows must be distinct")
    if manifest.get("schema") != 1 or not isinstance(manifest.get("approvals"), list):
        raise ValueError("Invalid existing approval manifest")
    # This only determines whether to attempt packaging. The unchanged exact
    # approval gate must verify the full records, binary hashes and evidence.
    matches = [a for a in manifest["approvals"] if a.get("pairId") == pin["pairId"] and a.get("source") == "managed" and a.get("platform") == "win32-x64"]
    if len(matches) != 2 or {a.get("kind") for a in matches} != {"ffmpeg", "ffprobe"}:
        return None
    return refs


def verify_run(kind, ref, run, payload, repository):
    workflow, required = WORKFLOWS[kind]
    if (run.get("id") != ref["id"] or run.get("head_sha") != ref["commit"] or run.get("head_branch") != BRANCH
            or run.get("path") != workflow or run.get("status") != "completed"
            or run.get("head_repository", {}).get("full_name", "").lower() != repository.lower()):
        raise ValueError("CI run is not the pinned repository, workflow and commit")
    jobs = payload.get("jobs", [])
    if payload.get("total_count") != len(jobs):
        raise ValueError("Incomplete CI job inventory")
    names = {job["name"]: job for job in jobs}
    if len(jobs) != len(names) or not required <= names.keys():
        raise ValueError("Missing or duplicate required CI jobs")
    for name in required:
        if names[name]["status"] != "completed" or names[name]["conclusion"] != "success":
            raise ValueError("Required CI job did not pass: " + name)
    if any(job["status"] != "completed" for job in jobs):
        raise ValueError("CI input run is still in progress")
    # The historic controlled workflow deliberately ran the public gate before
    # installer packaging. Its known installer failure does not invalidate the
    # separate tested binary and source jobs; the gate runs again here.
    optional = {"installer-candidate"} if kind == "media" else set()
    if set(names) - required - optional:
        raise ValueError("Unexpected CI jobs in pinned workflow")
    if run.get("conclusion") != "success":
        if kind != "media" or run.get("conclusion") != "failure" or names.get("installer-candidate", {}).get("conclusion") != "failure":
            raise ValueError("Pinned workflow did not finish successfully")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("plan", "verify"))
    parser.add_argument("pin", type=pathlib.Path)
    parser.add_argument("approvals", type=pathlib.Path)
    parser.add_argument("--repository")
    parser.add_argument("--metadata", type=pathlib.Path)
    args = parser.parse_args()
    refs = selection(json.loads(args.pin.read_text()), json.loads(args.approvals.read_text()))
    if args.mode == "plan":
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            out.write("ready=" + ("true" if refs else "false") + "\n")
            if refs:
                for key, ref in refs.items():
                    out.write(f"{key}_run={ref['id']}\n")
        print("Reviewed pin present; exact gate still required." if refs else "Installer held: no reviewed controlled pair pin.")
    else:
        if not refs or not args.metadata or not args.repository:
            raise ValueError("Reviewed controlled candidate selection required")
        for key, ref in refs.items():
            verify_run(key, ref, json.loads((args.metadata / (key + "-run.json")).read_text()),
                       json.loads((args.metadata / (key + "-jobs.json")).read_text()), args.repository)
        print("Immutable input workflows match pin and required CI jobs passed.")


if __name__ == "__main__":
    main()
