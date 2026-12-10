"""Qualify only a fresh private extraction of the reviewed Windows source archive."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

here = Path(__file__).resolve().parent
pin = json.loads((here / 'pin.json').read_text(encoding='utf-8-sig'))


def main(archive):
    if os.name != 'nt' or archive.drive.upper() != 'D:':
        raise ValueError('Windows qualification requires a D: sandbox archive')
    with archive.open('rb') as stream, tempfile.TemporaryDirectory(dir=archive.parent) as tmp:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != pin['archiveSha256']:
            raise ValueError('Unqualified Hermes archive')
        stream.seek(0)
        with tarfile.open(fileobj=stream) as source:
            # Extract ordinary files only; no links or packaged environment.
            source.extractall(tmp, members=(m for m in source if m.isfile()), filter='data')
        root = Path(tmp) / ('hermes-agent-' + pin['upstreamRevision'])
        module = root / 'hermes_cli/kanban_db.py'
        if hashlib.sha256(module.read_bytes()).hexdigest() != pin['pristineOwnerSha256']:
            raise ValueError('Unqualified pristine owner source')
        env = {k:v for k,v in os.environ.items() if not k.startswith(('HERMES_', 'PYTHON'))}
        env.update(HERMES_HOME=str(Path(tmp)/'profile'), HERMES_KANBAN_HOME=str(Path(tmp)/'profile'),
                   QUALIFICATION_ROOT=tmp, QUALIFICATION_SOURCE=str(root))
        Path(env['HERMES_HOME']).mkdir()
        helper = root / 'praxis-hermes-triage-recovery.py'
        def probe(args, data=''):
            run = subprocess.run([sys.executable, '-I', '-B', str(helper), *args], env=env, cwd=tmp,
                                 input=data, text=True, capture_output=True, check=True)
            return json.loads(run.stdout)
        helper.write_bytes((here.parents[1] / 'hermes' / 'triage-recovery.py').read_bytes())
        local_pin = root / 'praxis-hermes-owner.json'
        local_pin.write_bytes((here / 'pin.json').read_bytes())
        assert 'unavailable' in probe(['--capability'])
        helper.unlink()
        local_pin.unlink()
        subprocess.run(['node', '--input-type=module', '-e',
                        'const p = await import(process.argv[1]); await p.prepareConditionalTriageOwner(process.argv[2]);',
                        (here / 'package.mjs').as_uri(), str(root)], env=env, cwd=tmp, check=True)
        capability = probe(['--capability'])
        assert capability == {'capability': 'conditional-triage-v3', 'revision': pin['upstreamRevision'],
                              'packageRevision': pin['packageRevision'], 'ownerSha256': pin['sourceSha256']['kanban_db.py']}
        for data in ('{', '{}', 'null'):
            assert probe([], data) == {'denied':'descriptor'}
            assert probe(['--archive-settled'], data) == {'denied':'descriptor'}
            assert probe(['--append-message'], data) == {'denied':'descriptor'}
            assert probe(['--request-stop'], data) == {'denied':'descriptor'}
            assert probe(['--stop-scope'], data) == {'denied':'descriptor'}
        assert probe(['--archive-capability']) == {**capability, 'capability': 'conditional-settled-archive-v1'}
        assert probe(['--message-capability']) == {**capability, 'capability': 'conditional-worker-message-v1'}
        assert probe(['--stop-capability']) == {**capability, 'capability': 'conditional-worker-stop-v1'}
        assert not list(Path(env['HERMES_HOME']).rglob('*.db'))
        subprocess.run([sys.executable, '-I', '-B', str(here/'owner_checks.py')], env=env, cwd=tmp, check=True)
        archive_root = Path(tmp) / 'settled-archive'
        (archive_root / 'profile').mkdir(parents=True)
        archive_env = {**env, 'QUALIFICATION_ROOT': str(archive_root),
                       'HERMES_HOME': str(archive_root / 'profile'), 'HERMES_KANBAN_HOME': str(archive_root / 'profile')}
        subprocess.run([sys.executable, '-I', '-B', str(here/'archive-checks.py')],
                       env=archive_env, cwd=archive_root, check=True)
        # Isolated Python omits the checkout from sys.path. Load the reviewed
        # owner from this exact extraction before the checks import Hermes.
        check_owner = ('import runpy,sys; '
                       'assert runpy.run_path(sys.argv[1])["verified_owner"](); '
                       'sys.argv=sys.argv[2:]; runpy.run_path(sys.argv[0],run_name="__main__")')
        message_root = Path(tmp) / 'worker-message'
        (message_root / 'profile').mkdir(parents=True)
        message_env = {**env, 'QUALIFICATION_ROOT': str(message_root),
                       'HERMES_HOME': str(message_root / 'profile'), 'HERMES_KANBAN_HOME': str(message_root / 'profile')}
        subprocess.run([sys.executable, '-I', '-B', '-c', check_owner, str(helper), str(here/'message-checks.py')],
                       env=message_env, cwd=message_root, check=True)
        stop_root = Path(tmp) / 'worker-stop'
        (stop_root / 'profile').mkdir(parents=True)
        stop_env = {**env, 'QUALIFICATION_ROOT': str(stop_root),
                    'HERMES_HOME': str(stop_root / 'profile'), 'HERMES_KANBAN_HOME': str(stop_root / 'profile')}
        subprocess.run([sys.executable, '-I', '-B', '-c', check_owner, str(helper), str(here/'stop-checks.py')],
                       env=stop_env, cwd=stop_root, check=True)


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve(strict=True))
