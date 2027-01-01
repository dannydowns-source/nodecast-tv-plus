# Build 296 runtime licensing review

Status: preliminary; not release approval.

Candidate: Actions run 53058125704. Controlled compilation, Windows compatibility and source integrity jobs succeeded.

## GCC
The upstream GCC 13.2.0 Runtime Library Exception 3.1 permits distribution of covered runtime code combined with independent modules through eligible compilation processes. Reference: https://gnu.googlesource.com/gcc/+/refs/tags/releases/gcc-13.2.0/COPYING.RUNTIME

Verify the exact Ubuntu source package revision, its patches and the notices applicable to libgcc and libstdc++ before approval. The upstream exception alone does not establish the provenance of the packaged archives.

## MinGW-w64
Upstream explains that runtime notices should accompany binaries: https://github.com/mingw-w64/mingw-w64/blob/master/COPYING.MinGW-w64/COPYING.MinGW-w64.txt

Retrieve the exact distribution source revision and retain its runtime notices, including winpthreads. Do not substitute the current master branch notices for the exact revision.

## Release gate
Keep the production distribution pin and approval manifest unchanged until exact runtime evidence is reviewed, corresponding source availability is established, and the approved pair and installer are validated. No automatic approval is authorized by this document.
