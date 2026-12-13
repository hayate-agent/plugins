# Standalone plugin overlay release

`hayate-overlay.tar.gz` is the runtime asset for independent overlay installers.
It is not a Forgejo-generated source archive or the plugin bundle inside a Core
image. AgentLink imports `agent-link/vendor/websocket.mjs` at startup. The file
and its `ws-LICENSE` companion are generated from `agent-link/package-lock.json`
and intentionally not stored in Git. Running source-checkout tests alone does
not prove that either file made it into the runtime asset.

## Build and verify the release candidate

Use the exact commit the release tag will point to, Node 24, npm, and Python 3.
Build in a clean environment with no repository write or release credentials:

```sh
set -eu
REV=$(git rev-parse --verify "$REV^{commit}")
WORK=$(mktemp -d)
git archive --format=tar "$REV" > "$WORK/source.tar"
python3 scripts/overlay_artifact.py build "$WORK/source.tar" "$WORK/hayate-overlay.tar.gz" --public-source "$PWD"
python3 scripts/overlay_artifact.py verify "$WORK/hayate-overlay.tar.gz"
```

Use only an admitted public release commit. The builder binds its first-parent
comparison title to the revision embedded in the archive. Verification rejects a
new-format archive without matching notes; old-format overlays remain loadable.
No Git history is installed in the overlay.

The builder uses a fixed list of overlay roots, builds AgentLink from its locked
source, and checks both generated files. It imports the outbound plugin, client
and relay from a clean extraction of the finished archive. There is no
`node_modules` in the output, and files use the format supported by consumers.
The compatibility CI runs this build and smoke test on the exact pushed commit.

Upload **that exact tested file** as `hayate-overlay.tar.gz` on the intended
release/tag. Record its SHA-256, then redownload the release asset and require
both the same digest and a passing `verify` before changing any deployment pins.
Never replace the bytes of an existing release that installations pin by digest;
use a new tag for a corrected release. After updating a consumer, test a real
request through its live connection; Pod readiness alone does not prove that
AgentLink has connected.
