#!/usr/bin/env python3
"""Build and validate the standalone Hayate plugin overlay release asset."""

import argparse
import gzip
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile


ROOTS = frozenset('''agent-hub agent-link browser-bridge credentials dashboard-api docs
fritz-brain git-catalog identity ledger-sqlite mcp-gateway openbao shared workspace'''.split())
MAX_ASSET_BYTES = 4_000_000  # The SaaStaq installer reads at most this many bytes.
MAX_EXTRACTED_BYTES = 64_000_000
VENDOR = ('agent-link/vendor/websocket.mjs', 'agent-link/vendor/ws-LICENSE')
SMOKE = '''
import assert from 'node:assert/strict';
import outbound from './agent-link/outbound.mjs';
import { OutboundAgentLink } from './agent-link/websocket-client.mjs';
import { AgentRelay } from './agent-link/websocket-relay.mjs';
import { WebSocket, WebSocketServer } from './agent-link/vendor/websocket.mjs';
for (const entry of [outbound.activate, OutboundAgentLink, AgentRelay, WebSocket, WebSocketServer]) {
  assert.equal(typeof entry, 'function');
}
'''


def unpack(archive, target, *, source=False):
    seen = set()
    total = 0
    with tarfile.open(archive, 'r:' if source else 'r:gz') as tar:
        for entry in tar:
            # Do not let normalization hide aliases, escapes, or duplicate paths.
            name = PurePosixPath(entry.name)
            if not name.parts or str(name) != entry.name or name.is_absolute() or '..' in name.parts:
                raise ValueError(f'Unsafe archive path: {entry.name!r}')
            if name.parts[0] not in ROOTS:
                if source:
                    continue
                raise ValueError(f'Unexpected overlay path: {entry.name!r}')
            if 'node_modules' in name.parts or name in seen or not (entry.isfile() or entry.isdir()):
                raise ValueError(f'Unexpected overlay entry: {entry.name!r}')
            seen.add(name)
            dest = target / name
            if entry.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            total += entry.size
            if total > MAX_EXTRACTED_BYTES:
                raise ValueError('Overlay exceeds unpacked size limit')
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(entry) as src, dest.open('xb') as out:
                shutil.copyfileobj(src, out)


def verify(archive):
    if archive.stat().st_size > MAX_ASSET_BYTES:
        raise ValueError('Overlay exceeds consumer download size limit')
    with tempfile.TemporaryDirectory(prefix='hayate-overlay-smoke-') as tmp:
        root = Path(tmp)
        unpack(archive, root)
        for name in VENDOR:
            file = root / name
            if not file.is_file() or file.stat().st_size == 0:
                raise ValueError(f'Missing required overlay runtime file: {name}')
        # Import the real entrypoints from the freshly unpacked asset, without
        # project node_modules or NODE_OPTIONS preloads masking missing imports.
        env = {k: v for k, v in os.environ.items() if k not in ('NODE_PATH', 'NODE_OPTIONS')}
        smoke = subprocess.run(['node', '--input-type=module', '-e', SMOKE], cwd=root,
                               env=env, capture_output=True, text=True, timeout=30)
        if smoke.returncode:
            raise ValueError(f'Cannot load AgentLink from overlay: {smoke.stderr.strip()}')


def build(source, output):
    output = output.resolve()
    with tempfile.TemporaryDirectory(prefix='hayate-overlay-build-') as tmp:
        root = Path(tmp)
        tree = root / 'tree'
        unpack(source, tree, source=True)
        missing = sorted(name for name in ROOTS if not (tree / name).is_dir())
        if missing:
            raise ValueError(f'Tagged source is missing overlay roots: {missing}')
        subprocess.run(['npm', 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
                       cwd=tree / 'agent-link', check=True, timeout=180)
        subprocess.run(['npm', 'run', 'build'], cwd=tree / 'agent-link', check=True, timeout=60)
        shutil.rmtree(tree / 'agent-link/node_modules')
        # Stage on the output filesystem; a failed check must leave no new output.
        with tempfile.TemporaryDirectory(prefix='.overlay-', dir=output.parent) as stage:
            candidate = Path(stage) / output.name
            with candidate.open('wb') as stream, gzip.GzipFile(fileobj=stream, mode='wb', filename='', mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.USTAR_FORMAT) as tar:
                    for file in sorted(tree.rglob('*')):
                        if file.is_file():
                            # File-only entries also work with older overlay installers.
                            info = tarfile.TarInfo(file.relative_to(tree).as_posix())
                            info.size, info.mode = file.stat().st_size, 0o644
                            with file.open('rb') as data:
                                tar.addfile(info, data)
            verify(candidate)
            candidate.replace(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    package = commands.add_parser('build', help='build from an exact git archive')
    package.add_argument('source', type=Path)
    package.add_argument('asset', type=Path)
    check = commands.add_parser('verify', help='unpack and smoke-test the exact archive')
    check.add_argument('asset', type=Path)
    args = parser.parse_args()
    try:
        if args.command == 'build':
            build(args.source, args.asset)
        else:
            verify(args.asset)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f'Overlay artifact check failed: {error}\n')
    digest = hashlib.sha256(args.asset.read_bytes()).hexdigest()
    print(f'{digest}  {args.asset}')


if __name__ == '__main__':
    main()
