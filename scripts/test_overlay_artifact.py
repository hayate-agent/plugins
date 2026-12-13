import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from overlay_artifact import VENDOR, add_release_notes, verify


# Minimal functional entrypoints; CI also builds and verifies the actual tag source.
FILES = {
    'agent-link/outbound.mjs': b'export default { activate() {} };',
    'agent-link/websocket-client.mjs': b'export class OutboundAgentLink {}',
    'agent-link/websocket-relay.mjs': b'export class AgentRelay {}',
    VENDOR[0]: b'export class WebSocket {} export class WebSocketServer {}',
    VENDOR[1]: b'License notice',
}


class VerifyTest(unittest.TestCase):
    def verify_entries(self, entries):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / 'hayate-overlay.tar.gz'
            with tarfile.open(archive, 'w:gz') as tar:
                for name, body in entries:
                    info = tarfile.TarInfo(name)
                    info.size = len(body)
                    tar.addfile(info, io.BytesIO(body))
            verify(archive)

    def test_complete_archive_is_loadable(self):
        self.verify_entries(FILES.items())

    def test_notes_are_bound_to_the_archived_revision(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            metadata = root / 'shared'; metadata.mkdir()
            rev, parent = 'a' * 40, 'b' * 40
            (metadata / 'plugin-source-revision.txt').write_text(rev)
            receipt = root / 'history.txt'
            receipt.write_text(f'{rev}\n{parent}\nReal overlay change\n')
            add_release_notes(root, None, receipt)
            self.assertEqual(json.loads((metadata / 'plugin-release-notes.json').read_text()),
                             dict(schema=1, component='plugins', revision=rev, fromRevision=parent, notes=['Real overlay change']))
            receipt.write_text(f'{parent}\n{rev}\nWrong build\n')
            with self.assertRaises(ValueError):
                add_release_notes(root, None, receipt)

    def test_current_archives_require_matching_notes_but_legacy_archives_still_load(self):
        marker = ('shared/plugin-source-revision.txt', b'a' * 40)
        metadata = dict(schema=1, component='plugins', revision='a' * 40, notes=['Real overlay change'])
        name = 'shared/plugin-release-notes.json'
        entries = [*FILES.items(), marker]
        self.verify_entries([*entries, (name, json.dumps(metadata).encode())])
        with self.assertRaisesRegex(ValueError, 'Missing revision-bound'):
            self.verify_entries(entries)
        for change in ({'revision': 'b' * 40}, {'notes': ['💡' * 111]}, {'notes': ['bad\nline']}):
            with self.assertRaisesRegex(ValueError, 'Invalid revision-bound'):
                self.verify_entries([*entries, (name, json.dumps({**metadata, **change}).encode())])

    def test_release_regression_missing_bundle_or_license(self):
        for missing in VENDOR:
            with self.subTest(missing=missing):
                with self.assertRaisesRegex(ValueError, 'Missing required overlay runtime file'):
                    self.verify_entries((k, v) for k, v in FILES.items() if k != missing)

    def test_runtime_import_proves_more_than_file_presence(self):
        broken = FILES | {VENDOR[0]: b'import "./not-packaged.mjs";'}
        with self.assertRaisesRegex(ValueError, 'Cannot load AgentLink from overlay'):
            self.verify_entries(broken.items())

    def test_rejects_path_escape_duplicates_and_build_dependencies(self):
        for name in ('agent-link/../config', '/agent-link/config', VENDOR[0],
                     'agent-link/node_modules/ws/index.js', 'agent-link//alias'):
            with self.subTest(name=name):
                with self.assertRaises(ValueError):
                    self.verify_entries([*FILES.items(), (name, b'not runtime content')])


if __name__ == '__main__':
    unittest.main()
