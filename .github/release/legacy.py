"""Offline discovery replay. Call verify with already authenticated registry bytes.
The caller verifies dist-tags, public SRI and history, and selects the previous
releases. Only legacy.py and legacy.mjs are needed, with Python and Node 22+.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

NAME = '@dshos-link/connector'
WORKER = Path(__file__).resolve().with_name('legacy.mjs')
FIRST = ('0.3.3', '0.3.4', '0.3.5', '0.3.6')
NUMBER = r'(?:0|[1-9][0-9]{0,7})'
VERSION = re.compile(r'\.'.join([NUMBER] * 3))
DEVICE = re.compile(r'(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)', re.I)


def require(ok, reason):
    if not ok:
        raise ValueError('legacy replay: ' + reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def version_key(value):
    require(isinstance(value, str) and VERSION.fullmatch(value), 'expected stable version')
    return tuple(map(int, value.split('.')))


def members(blob):
    """Only regular npm members. Never extract tar paths or links directly."""
    require(isinstance(blob, bytes) and 0 < len(blob) <= 32 * 1024**2, 'invalid archive size')
    result, seen = {}, set()
    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as archive:
        for member in archive:
            parts = member.name.split('/')
            require(member.isfile() and parts[0] == 'package' and len(parts) > 1 and
                    member.offset_data + member.size <= 256 * 1024**2 and member.size >= 0 and
                    len(result) < 8192 and all(
                        re.fullmatch(r'[a-zA-Z0-9_.@+~-]+', p) and not p.endswith('.') and
                        not DEVICE.match(p) for p in parts[1:]), 'invalid archive member')
            key = '/'.join(parts[1:])
            require(key.casefold() not in seen, 'duplicate archive member')
            seen.add(key.casefold())
            result[key] = archive.extractfile(member).read()
    return result


def inspect(blob, version):
    files = members(blob)
    manifest = json.loads(files['package.json'])
    require(manifest['name'] == NAME and manifest['version'] == version and
            not manifest.get('private') and not set(manifest.get('scripts', {})) &
            {'preinstall', 'install', 'postinstall'}, 'unexpected package ' + version)
    payload = files['dist/updater.tgz']
    meta = json.loads(files['dist/updater-payload.json'])
    helper = members(payload)
    pkg = json.loads(helper['package.json'])
    require(pkg['name'] == meta['name'] == NAME + '-updater' and
            pkg['version'] == meta['version'] and meta['sha256'] == sha(payload) and
            meta['installedFiles'] == {n: sha(b) for n, b in helper.items()},
            'updater manifest mismatch ' + version)
    version_key(pkg['version'])
    return files, pkg['version'], helper['index.js']


def replay(node, archives, previous, target, phase):
    files, helper, parser = inspect(archives[previous], previous)
    args = {'from': previous, 'to': target, 'phase': phase, 'helper': helper}
    with tempfile.TemporaryDirectory(prefix='legacy-') as tmp:
        root = Path(tmp).resolve()
        (root / 'parser.bin').write_bytes(parser)
        (root / 'old.tgz').write_bytes(archives[previous])
        (root / 'target.tgz').write_bytes(archives[target])
        # Mirror the previous install for the real byte-for-byte backup check.
        for relative, data in files.items():
            dest = root / 'node_modules' / NAME / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as file:
                file.write(data)
        env = {k: v for k, v in os.environ.items() if k.upper() in ('WINDIR', 'SYSTEMROOT')}
        env.update(dict.fromkeys(('TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
                                 'LOCALAPPDATA', 'APPDATA'), str(root)))
        proc = subprocess.run([node, '--no-addons', str(WORKER)], cwd=str(root), env=env,
                              input=json.dumps(args).encode(), capture_output=True, timeout=60)
    if proc.returncode == 2 and b'UNREVIEWED:' in proc.stderr:
        raise ValueError('Unreviewed updater parser for ' + previous + ' (helper ' + helper +
                         ', index.js SHA-256 ' + sha(parser) + '). Stop promotion. Verify the '
                         'published tarball, review updater code, extraction boundaries and I/O, '
                         'then add its digest to legacy.mjs and rerun positive and negative cases.')
    require(proc.returncode == 0, 'worker failed for ' + previous + ' -> ' + target +
            ' (exit ' + str(proc.returncode) + ')')
    result = json.loads(proc.stdout)
    require(result['previous'] == previous and result['target'] == target and
            result['helper'] == helper and result['phase'] == phase and
            result['parserSha256'] == sha(parser) and all(result[k] is True for k in
            ('inputReplay', 'previousVerified', 'downloadVerified', 'limits')), 'invalid receipt')
    return result


def verify(archives, target, phase):
    """Return one receipt per old parser. Explicit latest calls are supported."""
    require(phase in ('next', 'latest'), 'expected next or latest')
    current = version_key(target)
    if target == '0.3.6':  # pre-release workflow rehearsal
        return []
    require(current >= (0, 3, 7) and target in archives and 2 <= len(archives) <= 5,
            'expected target and one to four previous versions')
    older = sorted((v for v in archives if v != target), key=version_key)
    require(all(version_key(v) < current for v in older), 'non-previous version')
    if target == '0.3.7':
        require(tuple(older) == FIRST, '0.3.7 requires 0.3.3 through 0.3.6')
    inspect(archives[target], target)  # data only; never run target code
    node = shutil.which('node')
    require(node and WORKER.is_file(), 'Node and legacy.mjs required')
    return [replay(str(Path(node).resolve()), archives, old, target, phase) for old in older]
