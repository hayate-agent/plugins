#!/usr/bin/env python3
"""Build and validate the standalone Hayate plugin overlay release asset."""

import argparse
import gzip
import hashlib
import json
import re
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
        marker = root / 'shared/plugin-source-revision.txt'
        if marker.is_file():
            revision = marker.read_text(encoding='ascii').strip()
            metadata = marker.parent / 'plugin-release-notes.json'
            if not re.fullmatch(r'[a-f0-9]{40}', revision) or not metadata.is_file() or metadata.stat().st_size > 8192:
                raise ValueError('Missing revision-bound overlay release notes')
            notes = json.loads(metadata.read_text(encoding='utf-8'))
            if (not isinstance(notes, dict) or notes.get('schema') != 1 or notes.get('component') != 'plugins'
                    or notes.get('revision') != revision or 'variant' in notes
                    or not valid_lines(notes.get('notes'))):
                raise ValueError('Invalid revision-bound overlay release notes')
        # Import the real entrypoints from the freshly unpacked asset, without
        # project node_modules or NODE_OPTIONS preloads masking missing imports.
        env = {k: v for k, v in os.environ.items() if k not in ('NODE_PATH', 'NODE_OPTIONS')}
        smoke = subprocess.run(['node', '--input-type=module', '-e', SMOKE], cwd=root,
                               env=env, capture_output=True, text=True, timeout=30)
        if smoke.returncode:
            raise ValueError(f'Cannot load AgentLink from overlay: {smoke.stderr.strip()}')


def valid_lines(notes):
    return isinstance(notes, list) and 0 < len(notes) <= 8 and all(
        isinstance(line, str) and line.strip() and len(line.encode('utf-16-le', errors='surrogatepass')) <= 440
        and not re.search(r'[\x00-\x1f\x7f]', line) for line in notes)


def add_release_notes(tree, history, receipt=None):
    marker = tree / 'shared/plugin-source-revision.txt'
    if not marker.is_file():
        return  # Historical overlay without the runtime version contract.
    revision = marker.read_text(encoding='ascii').strip()
    if not (history or receipt) or not re.fullmatch(r'[a-f0-9]{40}', revision):
        raise ValueError('Overlay release notes require the exact public source checkout')
    def git(*args):
        return subprocess.check_output(['git', '-C', str(history), *args], encoding='utf-8', timeout=20).strip()
    source = git('show', '-s', '--format=%H%n%P%n%s', revision) if history else receipt.read_text(encoding='utf-8').strip()
    head, parents, subject = source.split('\n')
    previous = parents.split()[:1]
    if head != revision or not previous or not re.fullmatch(r'[a-f0-9]{40}', previous[0]):
        raise ValueError('Overlay release source comparison is not verified')
    # The packaging input is public, admitted release source. Never walk other
    # refs or include private patch content. The first-parent boundary is explicit.
    subject = ' '.join(subject.split()).encode('utf-16-le')[:440].decode('utf-16-le', errors='ignore')
    if not subject or re.search(r'[\x00-\x1f\x7f]', subject):
        raise ValueError('Invalid overlay source comparison title')
    notes = dict(schema=1, component='plugins', revision=revision, fromRevision=previous[0], notes=[subject])
    (marker.parent / 'plugin-release-notes.json').write_text(json.dumps(notes) + '\n', encoding='utf-8')


def build(source, output, history=None, receipt=None):
    output = output.resolve()
    with tempfile.TemporaryDirectory(prefix='hayate-overlay-build-') as tmp:
        root = Path(tmp)
        tree = root / 'tree'
        unpack(source, tree, source=True)
        add_release_notes(tree, history, receipt)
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
    history = package.add_mutually_exclusive_group()
    history.add_argument('--public-source', type=Path, help='checkout used to create the public release archive')
    history.add_argument('--public-history', type=Path, help='trusted build-stage commit receipt (%H%n%P%n%s)')
    check = commands.add_parser('verify', help='unpack and smoke-test the exact archive')
    check.add_argument('asset', type=Path)
    args = parser.parse_args()
    try:
        if args.command == 'build':
            build(args.source, args.asset, args.public_source, args.public_history)
        else:
            verify(args.asset)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f'Overlay artifact check failed: {error}\n')
    digest = hashlib.sha256(args.asset.read_bytes()).hexdigest()
    print(f'{digest}  {args.asset}')


if __name__ == '__main__':
    main()
