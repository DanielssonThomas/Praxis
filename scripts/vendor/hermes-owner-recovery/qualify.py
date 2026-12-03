"""Qualify only a fresh private extraction of the reviewed Windows source archive."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

REV = 'a428f5344f777ccafe389c79d5b09384abef1437'
ARCHIVE = '8feafc6ad484d69363c34e6f9f071ab08af8dc6933b5892951b9221a99d8dc78'
PRISTINE = '9988bf3353a7fe84e1c61aba8fc1ed110f8d4fab30564fe2eea13915a9407e0d'
here = Path(__file__).resolve().parent


def main(archive):
    if os.name != 'nt' or archive.drive.upper() != 'D:':
        raise ValueError('Windows qualification requires a D: sandbox archive')
    with archive.open('rb') as stream, tempfile.TemporaryDirectory(dir=archive.parent) as tmp:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != ARCHIVE:
            raise ValueError('Unqualified Hermes archive')
        stream.seek(0)
        with tarfile.open(fileobj=stream) as source:
            # Extract ordinary files only; no links or packaged environment.
            source.extractall(tmp, members=(m for m in source if m.isfile()), filter='data')
        root = Path(tmp) / ('hermes-agent-' + REV)
        module = root / 'hermes_cli/kanban_db.py'
        if hashlib.sha256(module.read_bytes()).hexdigest() != PRISTINE:
            raise ValueError('Unqualified pristine owner source')
        env = {k:v for k,v in os.environ.items() if not k.startswith(('HERMES_', 'PYTHON'))}
        env.update(HERMES_HOME=str(Path(tmp)/'profile'), HERMES_KANBAN_HOME=str(Path(tmp)/'profile'),
                   PYTHONPATH=str(root), PYTHONDONTWRITEBYTECODE='1', QUALIFICATION_ROOT=tmp)
        Path(env['HERMES_HOME']).mkdir()
        helper = [sys.executable, str(here.parents[1]/'hermes-triage-recovery.py')]
        def probe(args, data=''):
            run = subprocess.run(helper + args, env=env, cwd=tmp, input=data, text=True, capture_output=True, check=True)
            return json.loads(run.stdout)
        assert 'unavailable' in probe(['--capability'])
        extension = here / 'owner-extension.py'
        with module.open('ab') as out:
            out.write(b'\n\n' + extension.read_text(encoding='utf-8').encode())
        assert probe(['--capability'])['capability'] == 'conditional-triage-v1'
        for data in ('{', '{}', 'null'):
            assert probe([], data) == {'denied':'descriptor'}
        assert not list(Path(env['HERMES_HOME']).rglob('*.db'))
        subprocess.run([sys.executable, str(here/'owner_checks.py')], env=env, cwd=tmp, check=True)


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve(strict=True))
