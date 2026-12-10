"""Read the receipt next to a locally archived IPA/APK/AAB. Never infer an old build from today's checkout."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time

RECEIPT = 'native-build-provenance.json'
SHA = re.compile(r'(?:[0-9a-f]{40}|[0-9a-f]{64})')
SUFFIXES = {'.ipa', '.apk', '.aab'}


def read_receipt(directory):
    filename = directory / RECEIPT
    if not stat.S_ISREG(filename.lstat().st_mode) or filename.stat().st_size > 4 * 1024 * 1024:
        raise ValueError('invalid receipt')
    value = json.loads(filename.read_bytes())
    if not isinstance(value, dict) or value.get('schemaVersion') != 1 or value.get('kind') != 'native-build':
        raise ValueError('unknown receipt format')
    platform = value.get('platform')
    suffixes = {'ios': {'.ipa'}, 'android': {'.apk', '.aab'}}.get(platform)
    artifacts = value.get('artifacts')
    if not suffixes or not isinstance(artifacts, list) or not 1 <= len(artifacts) <= len(suffixes):
        raise ValueError('invalid artifact inventory')
    seen = set()
    for artifact in artifacts:
        name = artifact['fileName']
        suffix = Path(name).suffix
        if (name != Path(name).name or re.search(r'[\\:\x00-\x1f\x7f]', name)
                or suffix not in suffixes or suffix in seen or artifact.get('artifactType') != suffix[1:]
                or not re.fullmatch(r'[0-9a-f]{64}', artifact['sha256'])
                or type(artifact.get('size')) is not int or artifact['size'] <= 0):
            raise ValueError('invalid artifact')
        seen.add(suffix)
    if value.get('sourceStatus') not in ('unknown', 'incomplete', 'changed', 'reusedInputs', 'dirty', 'observedClean'):
        raise ValueError('invalid source status')
    if (type(value.get('buildCodeNum')) is not int or value['buildCodeNum'] < 0
            or not all(isinstance(value.get(key), str) and value[key] for key in ('versionName', 'buildId'))):
        raise ValueError('invalid build identity')
    refs = []
    for key in ('before', 'after'):
        snapshot = value.get(key)
        if snapshot is None and value['sourceStatus'] == 'unknown':
            continue
        if not isinstance(snapshot, dict) or type(snapshot.get('complete')) is not bool:
            raise ValueError('invalid snapshot')
        rows = snapshot['repositories']
        if (not isinstance(rows, list) or not rows or len(rows) > 512
                or any(not isinstance(row, dict) or not isinstance(row.get('path'), str)
                       or row.get('dirty') not in ('clean', 'dirty', 'unknown')
                       or any(row.get(k) is not None and not SHA.fullmatch(row[k])
                              for k in ('head', 'parentCommitPin', 'parentIndexPin')) for row in rows)):
            raise ValueError('invalid repository list')
        if rows[0]['path'] != '.' or len({row['path'] for row in rows}) != len(rows):
            raise ValueError('invalid repository paths')
        if value['sourceStatus'] in ('dirty', 'observedClean') and (
                not snapshot['complete'] or any(not row.get('head') for row in rows)):
            raise ValueError('inconsistent source status')
        refs.append([(r['path'], r.get('head'), r.get('parentCommitPin'), r.get('parentIndexPin')) for r in rows])
        if value['sourceStatus'] == 'observedClean' and (
                any(row['dirty'] != 'clean' or row.get('gaps') or
                    (row['path'] != '.' and not (row['head'] == row.get('parentCommitPin') == row.get('parentIndexPin')))
                    for row in rows) or snapshot.get('gaps')):
            raise ValueError('inconsistent clean snapshot')
    if value['sourceStatus'] in ('dirty', 'observedClean') and (
            refs[0] != refs[1] or value.get('quickBuild') or value.get('nativeProjectMode') == 'reuse'
            or value.get('flowMode') != 'full'):
        raise ValueError('inconsistent build boundaries')
    return value


def verify(directory, artifacts):
    deadline = time.monotonic() + 45
    names = {item['fileName'] for item in artifacts}
    if names != {p.name for p in directory.iterdir() if p.suffix.lower() in SUFFIXES}:
        return 'mismatch'
    for item in artifacts:
        file = directory / item['fileName']
        info = file.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size != item['size']:
            return 'mismatch'
        digest = hashlib.sha256()
        with file.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                if time.monotonic() >= deadline:
                    return 'unknown'
                digest.update(chunk)
        if digest.hexdigest() != item['sha256']:
            return 'mismatch'
    return 'matched'


def history(project, receipt, repo, commit, env):
    # Both captures must identify the same checkout. Reused native inputs may predate the observation.
    if receipt['sourceStatus'] not in ('observedClean', 'dirty'):
        return 'unknown'
    heads = []
    for phase in ('before', 'after'):
        snapshot = receipt.get(phase) or {}
        rows = [r for r in snapshot.get('repositories', []) if r['path'] == repo]
        if len(rows) != 1 or not rows[0].get('head'):
            return 'unknown'
        heads.append(rows[0]['head'])
    if heads[0] != heads[1]:
        return 'unknown'
    root = project.resolve()
    checkout = root / repo
    if (checkout != root and root not in checkout.parents) or checkout.resolve() != checkout or not checkout.is_dir():
        return 'unknown'

    def git(*args):
        return subprocess.run(['git', '--no-replace-objects', '-C', str(checkout), *args],
                              env={**env, 'GIT_GRAFT_FILE': os.devnull}, capture_output=True, timeout=5)
    top = git('rev-parse', '--show-toplevel')
    if top.returncode or Path(os.fsdecode(top.stdout.rstrip(b'\n'))).resolve() != checkout:
        return 'unknown'
    for sha in (heads[0], commit):
        result = git('cat-file', '-t', sha)
        if result.returncode or result.stdout.strip() != b'commit':
            return 'unknown'
    ancestry = git('merge-base', '--is-ancestor', commit, heads[0])
    if ancestry.returncode == 0:
        return 'matched'
    if ancestry.returncode == 1 and git('rev-parse', '--is-shallow-repository').stdout.strip() == b'false':
        return 'mismatch'
    return 'unknown'


def inspect(directory, project, arguments, git_env):
    checks = {key: 'unknown' if arguments.get(arg) else 'notRequested'
              for key, arg in [('artifacts', 'verifyArtifacts'), ('history', 'fixCommit')]}
    report = {'schemaVersion': 1, 'status': 'unknown', 'manifest': {'status': 'missingOrInvalid'},
              'requestedChecks': checks, 'artifacts': {'status': 'unknown' if arguments.get('verifyArtifacts') else 'notChecked'},
              'history': {'status': checks['history']}}
    try:
        data = read_receipt(directory)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return report
    report['manifest'] = {k: data.get(k) for k in (
        'kind', 'platform', 'versionName', 'buildCodeNum', 'buildId', 'releaseType', 'runEnv', 'flowMode', 'quickBuild', 'nativeProjectMode')}
    report['manifest']['status'] = 'valid'
    report['source'] = {'sourceStatus': data['sourceStatus']}
    for phase in ('before', 'after'):
        snapshot = data.get(phase)
        if snapshot is None:
            report['source'][phase] = None
            continue
        rows = snapshot['repositories']
        # Large monorepos keep the complete evidence in the receipt. The MCP response shows
        # the requested repository as well as the root and names the omitted count explicitly.
        summary = {k: snapshot.get(k) for k in ('capturedAt', 'complete', 'gaps')}
        if len(rows) > 48:
            summary['totalRepositories'] = len(rows)
            rows = [row for row in rows if row['path'] in ('.', arguments.get('repo'))]
            summary['omittedRepositories'] = summary['totalRepositories'] - len(rows)
            summary['fullRecord'] = RECEIPT
        summary['repositories'] = [{k: row.get(k) for k in
            ('path', 'parentPath', 'parentCommitPin', 'parentIndexPin', 'head', 'branch', 'dirty', 'gaps')} for row in rows]
        report['source'][phase] = summary
    report['coverage'] = {'source': 'gitCheckoutAtBuildBoundaries', 'compiledFixPresence': 'notProven',
                          'artifacts': 'unsignedLocalRecord'}
    report['artifacts']['files'] = [{k: a[k] for k in ('fileName', 'artifactType', 'size', 'sha256')} for a in data['artifacts']]
    if arguments.get('verifyArtifacts'):
        try:
            checks['artifacts'] = verify(directory, data['artifacts'])
        except OSError:
            pass
    if arguments.get('fixCommit'):
        try:
            checks['history'] = history(project, data, arguments.get('repo', '.'), arguments['fixCommit'], git_env)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    if arguments.get('verifyArtifacts'):
        report['artifacts']['status'] = checks['artifacts']
    if arguments.get('fixCommit'):
        outcome = checks['history']
        report['history'] = {'status': 'unknown' if outcome == 'unknown' else 'known',
                             'repo': arguments.get('repo', '.'), 'commit': arguments['fixCommit'],
                             'historyContainsCommit': {'matched': True, 'mismatch': False}.get(outcome)}
    if 'mismatch' in checks.values():
        report['status'] = 'mismatch'
    elif 'unknown' not in checks.values() and data['sourceStatus'] in ('dirty', 'observedClean'):
        report['status'] = 'recorded'
    return report
