#!/usr/bin/env python3
"""Git Desk MCP stdio server with a read-only CLI.

    git-desk-mcp.py --project DIR
    git-desk-mcp.py --project DIR tools [FILTER]
    git-desk-mcp.py --project DIR schema TOOL [--action NAME]
    git-desk-mcp.py --project DIR call TOOL [JSON|-]

The CLI reads the full installed catalogue, independent of MCP toolset selection.
Calls require readOnlyHint=true. A dash reads a JSON object from standard input.
"""
import argparse
import copy
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import socket
import stat
import sys
import hashlib
import platform
import subprocess
import shutil
import threading
import time
from collections import deque
from datetime import datetime, timezone

VERSIONS = ('2025-11-25', '2025-06-18', '2025-03-26')

LIMIT = 1024 * 1024
ASSET_CONTENT_LIMIT = 8 * 1024 * 1024
FRAME_LIMIT = 64 * 1024 * 1024
MCP_REPLY_LIMIT = 64 * 1024
PAGE_SIZE = 48
TIMEOUTS = {'inspect': 25, 'default': 120, 'long': 360}
READ_PARALLEL = 4
READ_QUEUE_LIMIT = 64
CATALOGUE_POLL_SECONDS = 2.0
ADAPTER_FIELDS = ('timeoutClass',)
HEADLESS_TIMEOUT = 120
HEADLESS_EXECUTE_TIMEOUT = 600
ADAPTER_FILE = Path(__file__).resolve()
ADAPTER_LOADED_SHA = hashlib.sha256(ADAPTER_FILE.read_bytes()).hexdigest()
EXTENSION = 'cocos-git-desk'
CONFIG_FILE = 'git-desk.config.json'
STATIC_DIR = ADAPTER_FILE.parents[1] / 'static'


def manifest():
    try:
        data = json.loads((STATIC_DIR.parent / 'package.json').read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


MANIFEST = manifest()
LEGACY = str(MANIFEST.get('editor', '')).startswith('>=2.4') or ('panel' in MANIFEST and 'panels' not in MANIFEST)
EXTENSION_DIR = ('packages/' if LEGACY else 'extensions/') + EXTENSION
CATALOGUES = ('core',) if LEGACY else ('core', 'inspector', 'bridge', 'i18n')
OFFLINE = 'Git Desk in Cocos Creator is not reachable: {reason}. No request was sent.'
OFFLINE_STEP = ('Open the correct project and check that Git Desk is enabled in the Extension Manager. '
                'Check status after reload and do not retry unconfirmed writes.')
TOOLSETS = ('common', 'git', 'inspect', 'edit', 'debug', 'legacy')
COMMON_ACTIONS = frozenset(('stage', 'unstage', 'stageLines', 'unstageLines', 'commit', 'commitSelected',
                            'amendCommit', 'fetch', 'fetchAll', 'push', 'syncPush', 'pull', 'switch', 'createBranch'))
COMMON_TOOLS = frozenset((
    'git_desk_query', 'git_desk_task_start', 'git_desk_task_extend', 'git_desk_task_changes', 'git_desk_task_list',
    'git_desk_commit_check', 'git_desk_prepare', 'git_desk_execute', 'git_desk_task_status',
    'git_desk_task_rebase', 'git_desk_scope_review',
    'creator_environment_diagnose', 'creator_editor_state', 'creator_script_diagnostics',
    'creator_asset_query', 'creator_asset_users', 'creator_scene_tree', 'creator_node_inspect',
    'creator_meta_check', 'creator_prefab_diff', 'creator_language_keys',
    'creator_assets_refresh', 'creator_preview', 'creator_scene_open', 'creator_scene_save',
    'creator_property_set',
    'runtime_inspector_status', 'runtime_inspector_hierarchy', 'runtime_inspector_inspect',
    'runtime_inspector_locate', 'runtime_inspector_layout',
    'browser_debug_status', 'browser_debug_identity', 'browser_debug_enable',
    'browser_debug_timeline', 'browser_debug_screenshot',
    'browser_debug_scenario_run', 'browser_debug_scenario_status', 'browser_debug_export',
    'browser_debug_disable', 'browser_debug_mock_list', 'browser_debug_mock_clear',
))
HEADLESS_TOOLS = ('git_desk_query', 'git_desk_task_start', 'git_desk_task_extend', 'git_desk_task_changes',
                  'git_desk_task_list', 'git_desk_commit_check', 'git_desk_task_rebase',
                  'git_desk_prepare', 'git_desk_execute', 'git_desk_task_status')

DEFAULT_STEPS = {
    'rejected': 'Nothing changed. Check the arguments and capabilities before calling again.',
    'conflict': 'Re-read the current state and preserve other edits and unsaved drafts.',
    'unknown': 'Check the current state before retrying. Do not repeat an uncertain write.',
}
NEXT_STEPS = {
    'TOOLSET_DISABLED': 'Set GIT_DESK_TOOLSETS to include the required group and reconnect the client.',
    'PUSH_REMOTE_MOVED': 'Inspect the syncPush plan, authorization and stop reasons before proceeding.',
    'HUMAN_CONFIRMATION_REQUIRED': 'Review the push in Creator. A human must confirm it.',
    'TASK_NOT_FOUND': 'Inspect git_desk_task_list and verify the project and context.',
    'CONNECTION_INVALID': 'Check the project and reload Git Desk to recreate the private connection file.',
}
NO_RETRY = {'CAPABILITY_MISSING', 'TASK_NOT_FOUND', 'CONTEXT_SCOPE_REFUSED', 'PREVIEW_BOOT_ERROR', 'PREVIEW_NOT_OPEN',
            'TOOLSET_DISABLED', 'PUSH_REMOTE_MOVED', 'HUMAN_CONFIRMATION_REQUIRED', 'HUMAN_DECLINED', 'HUMAN_CONFIRMATION_TIMEOUT'}
CONFLICT_CODES = {'STATE_CHANGED', 'SCOPE_CHANGED', 'CONFLICT_BEFORE_WRITE'}


class ToolError(ValueError):
    outcome = 'unknown'
    default_code = 'OPERATION_FAILED'

    def __init__(self, error, next_step='', code=None, may_have_side_effects=None, retry=None, details=None):
        error = str(error)
        joined = error.rstrip('. ') + '. ' + next_step if next_step and error else (error or next_step)
        super().__init__(joined)
        self.error, self.next_step, self.code = error, next_step, code or self.default_code
        self.may_have_side_effects = self.outcome == 'unknown' if may_have_side_effects is None else may_have_side_effects
        self.retry = (self.outcome == 'rejected' and self.code not in NO_RETRY) if retry is None else retry
        self.details = details or {}

    def structured(self):
        return {**self.details, 'ok': False, 'outcome': self.outcome, 'code': self.code, 'retry': self.retry,
                'mayHaveSideEffects': self.may_have_side_effects, 'error': self.error,
                'nextStep': self.next_step or NEXT_STEPS.get(self.code) or DEFAULT_STEPS[self.outcome]}


class Rejected(ToolError):
    """The call was refused or never sent, so nothing changed."""
    outcome = 'rejected'
    default_code = 'REJECTED_BEFORE_WRITE'


class Conflict(Rejected):
    outcome = 'conflict'
    default_code = 'CONFLICT_BEFORE_WRITE'


def failure_reply(error):
    if isinstance(error, ToolError):
        return error.structured()
    return ToolError(str(error), code='ADAPTER_ERROR').structured()


def normalize_failure(reply):
    if not isinstance(reply, dict) or reply.get('ok') is not False:
        return reply
    code = reply.get('code') if isinstance(reply.get('code'), str) and reply.get('code') else 'OPERATION_FAILED'
    effects = reply.get('mayHaveSideEffects')
    outcome = 'unknown' if effects is not False else 'conflict' if code in CONFLICT_CODES else 'rejected'
    if reply.get('outcome') in ('rejected', 'conflict', 'unknown'):
        outcome = reply['outcome']
    normalized = dict(reply)
    normalized['code'] = code
    normalized['outcome'] = outcome
    normalized['mayHaveSideEffects'] = effects is not False
    normalized.setdefault('retry', outcome == 'rejected' and code not in NO_RETRY)
    normalized.setdefault('error', '')
    if not isinstance(normalized.get('nextStep'), str) or not normalized['nextStep']:
        normalized['nextStep'] = NEXT_STEPS.get(code) or DEFAULT_STEPS[outcome]
    return normalized


def i18n_enabled(project):
    """True when the project's git-desk.config.json sets a non-empty i18n.keyPattern; a missing or invalid file means no."""
    try:
        config = json.loads((project / CONFIG_FILE).read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError):
        return False
    section = config.get('i18n') if isinstance(config, dict) else None
    pattern = section.get('keyPattern') if isinstance(section, dict) else None
    return isinstance(pattern, str) and pattern != ''


def enabled_catalogues(project):
    return [name for name in CATALOGUES if name != 'i18n' or i18n_enabled(project)]


def catalogue_signature(project):
    # Configuration affects which files are active. Also detect atomic replacement with equal sizes.
    return tuple((name, info.st_ino, info.st_mtime_ns, info.st_size)
                 for name in enabled_catalogues(project)
                 for info in [(STATIC_DIR / ('mcp-tools.' + name + '.json')).stat()])


def load_catalogue(project, static_dir=STATIC_DIR):
    catalogue, digest = {}, hashlib.sha256()
    for group in enabled_catalogues(project):
        path = static_dir / ('mcp-tools.' + group + '.json')
        raw = path.read_bytes()
        digest.update(raw)
        entries = json.loads(raw.decode('utf-8'))
        if not isinstance(entries, list):
            raise ValueError('Invalid tool catalogue: ' + path.name)
        for tool in entries:
            name = tool.get('name') if isinstance(tool, dict) else None
            if not isinstance(name, str) or not name or name in catalogue or not isinstance(tool.get('inputSchema'), dict):
                raise ValueError('Duplicate or invalid tool in ' + path.name)
            if not LEGACY or name.startswith('git_desk_'):
                catalogue[name] = tool
    tools = [{k: v for k, v in tool.items() if k not in ADAPTER_FIELDS} for tool in catalogue.values()]
    return catalogue, tools, digest.hexdigest()


def load_tools(project, static_dir=STATIC_DIR):
    return list(load_catalogue(project, static_dir)[0].values())


def server_version():
    version = MANIFEST.get('version')
    return version if isinstance(version, str) and version else '0.0.0'


def toolset_of(tool):
    name = tool.get('name') if isinstance(tool, dict) else None
    if not isinstance(name, str):
        return None
    if str(tool.get('description', '')).startswith('Deprecated'):
        return 'legacy'
    if name.startswith('git_desk_'):
        return 'git'
    if name.startswith('browser_debug_'):
        return 'debug'
    if name.startswith('runtime_inspector_'):
        return 'inspect'
    if name.startswith('creator_'):
        return 'inspect' if (tool.get('annotations') or {}).get('readOnlyHint') is True else 'edit'
    return None


def enabled_toolsets(raw=None):
    raw = os.environ.get('GIT_DESK_TOOLSETS', '') if raw is None else raw
    names = [part.strip().lower() for part in raw.split(',') if part.strip()]
    unknown = [part for part in names if part != 'all' and part not in TOOLSETS]
    valid = [part for part in names if part in TOOLSETS]
    if 'all' in names:
        return frozenset(TOOLSETS), unknown
    if not valid:
        return frozenset(('common',)), unknown
    return frozenset(valid), unknown


def tool_enabled(tool, toolsets):
    group = toolset_of(tool)
    return group is None or group in toolsets or (
        'common' in toolsets and group != 'legacy' and tool.get('name') in COMMON_TOOLS)


def exposed_tool(tool, toolsets):
    if tool['name'] != 'git_desk_prepare' or 'git' in toolsets:
        return tool
    # Filter only a copy. The CLI and sessions that opt into Git still use all action branches.
    result = copy.deepcopy(tool)
    operation = result['inputSchema']['properties']['operation']
    operation['oneOf'] = [branch for branch in operation['oneOf']
                          if branch['properties']['action']['const'] in COMMON_ACTIONS]
    operation['properties']['action']['enum'] = [branch['title'] for branch in operation['oneOf']]
    operation['description'] = 'Common actions only. The git group exposes all actions supported by this build.'
    return result


def list_page(tools, toolsets, digest, cursor):
    available = [tool for tool in tools if tool_enabled(tool, toolsets)]
    offset = 0
    if cursor is not None:
        if not isinstance(cursor, str) or not re.fullmatch(r'[a-f0-9]{64}:[1-9][0-9]{0,5}', cursor):
            raise ValueError('Invalid tools/list cursor')
        revision, index = cursor.split(':')
        offset = int(index)
        if revision != digest or offset % PAGE_SIZE or offset >= len(available):
            raise ValueError('Unknown or stale tools/list cursor. Restart from the first page.')
    end = offset + PAGE_SIZE
    page = {'tools': [exposed_tool(tool, toolsets) for tool in available[offset:end]]}
    if end < len(available):
        page['nextCursor'] = digest + ':' + str(end)
    return page


def tool_timeout(tool):
    """Seconds to wait for one tool, from its catalogue timeoutClass; unknown or missing classes keep the long wait."""
    kind = tool.get('timeoutClass') if isinstance(tool, dict) else None
    return TIMEOUTS.get(kind, TIMEOUTS['default']) if isinstance(kind, str) else TIMEOUTS['default']


def timeout_advice(name, tool):
    read_only = ((tool or {}).get('annotations') or {}).get('readOnlyHint') is True
    if name == 'browser_debug_scenario_run':
        check = 'browser_debug_scenario_status'
    elif name.startswith(('browser_debug_', 'runtime_inspector_')):
        check = 'browser_debug_status or runtime_inspector_status'
    elif name.startswith('creator_'):
        check = 'creator_editor_state'
    elif name in ('git_desk_task_start', 'git_desk_task_extend', 'git_desk_task_rebase'):
        check = 'git_desk_task_list or git_desk_task_changes'
    elif name.startswith('git_desk_context_'):
        check = 'git_desk_context_list'
    elif name == 'git_desk_scope_review':
        check = 'git_desk_scope_review with mode=status'
    else:
        check = 'git_desk_task_status'
    return 'Check ' + check + ' before retrying. Do not repeat an uncertain write.', not read_only


def offline(reason):
    return Rejected(OFFLINE.format(reason=reason), OFFLINE_STEP, code='CREATOR_UNAVAILABLE', retry=False)


def connection_info(project):
    filename = project / EXTENSION_DIR / '.cache' / 'agent-connection.json'
    try:
        info = filename.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
            raise Rejected('Expected a regular connection file under 4 KiB', code='CONNECTION_INVALID')
        if os.name != 'nt' and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077):
            raise Rejected('Creator connection file must be private to this user', code='CONNECTION_INVALID')
        connection = json.loads(filename.read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise offline('connection file not found: ' + str(filename))
    except Rejected:
        raise
    except (OSError, ValueError) as error:
        raise Rejected('Cannot read the connection file: ' + str(error), code='CONNECTION_INVALID')
    if (not isinstance(connection, dict) or connection.get('schema') != 1 or not isinstance(connection.get('project'), str)
            or not connection['project'] or Path(connection['project']).resolve() != project):
        raise Rejected('Creator connection belongs to a different project', code='CONNECTION_INVALID')
    port, token = connection.get('port'), connection.get('token')
    if type(port) is not int or not 0 < port < 65536 or not isinstance(token, str) or not re.fullmatch('[a-f0-9]{64}', token):
        raise Rejected('Invalid Creator connection metadata', code='CONNECTION_INVALID')
    return connection


def skew_hint(project, digest):
    try:
        connection = connection_info(project)
    except (ValueError, OSError):
        return ''
    loaded = connection.get('catalogueSha256')
    version = connection.get('extensionVersion')
    if not loaded or loaded == digest:
        return ''
    return ('The loaded Git Desk extension (%s) and the current catalogue differ. '
            'Check the project and reload the extension before using a new tool.' %
            (version[:64] if isinstance(version, str) else 'unknown'))


def transport(project, name, arguments, timeout=120, tool=None):
    connection = connection_info(project)
    port, token = connection['port'], connection['token']
    body = json.dumps({'name': name, 'arguments': arguments}, ensure_ascii=False).encode('utf-8')
    if name == 'creator_asset_write' and isinstance(arguments.get('content'), str):
        if len(arguments['content'].encode('utf-8')) > ASSET_CONTENT_LIMIT:
            raise Rejected('Asset content exceeds 8 MiB', code='REQUEST_TOO_LARGE')
    if len(body) > (FRAME_LIMIT if name == 'creator_asset_write' else LIMIT):
        raise Rejected('Tool request too large', code='REQUEST_TOO_LARGE')
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        try:
            client.connect()
        except PermissionError as error:
            raise Rejected('Cannot access the local Creator port: ' + str(error), code='CONNECTION_BLOCKED')
        except OSError as error:
            raise offline('cannot connect to port %d (%s)' % (port, error))
        step, effects = timeout_advice(name, tool)
        try:
            client.request('POST', '/rpc', body, {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
            response = client.getresponse()
            raw = response.read(256 * 1024 + 1)
        except (TimeoutError, socket.timeout):
            raise ToolError('%s timed out after %s s' % (name, timeout), step, code='TIMEOUT',
                            may_have_side_effects=effects, retry=not effects)
        except (OSError, http.client.HTTPException) as error:
            raise ToolError('Connection interrupted: ' + str(error), step, code='CONNECTION_LOST',
                            may_have_side_effects=effects, retry=not effects)
        if len(raw) > 256 * 1024:
            raise ToolError('Creator response exceeds 256 KiB', step, code='RESPONSE_TOO_LARGE')
        try:
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise ValueError('Expected a JSON object')
        except ValueError:
            raise ToolError('Invalid Creator response (HTTP %d)' % response.status, step, code='INVALID_RESPONSE')
        if response.status != 200:
            text = result.get('error') or 'Creator rejected the request (HTTP %d)' % response.status
            code = result.get('code') if isinstance(result.get('code'), str) else None
            if result.get('outcome') == 'conflict':
                raise Conflict(text, DEFAULT_STEPS['conflict'], code=code)
            if result.get('outcome') in ('rejected-before-write', 'rejected') or response.status in (401, 403, 413):
                raise Rejected(text, result.get('nextStep') or NEXT_STEPS.get(code, DEFAULT_STEPS['rejected']), code=code)
            raise ToolError(text, step, code=code, may_have_side_effects=effects, retry=not effects)
        if type(result.get('ok')) is not bool:
            raise ToolError('Missing Creator response status', step, code='INVALID_RESPONSE')
        return result
    finally:
        client.close()


def fit_reply(value, limit, hint=''):
    size = lambda item: len(json.dumps(item, ensure_ascii=False).encode('utf-8', 'surrogatepass'))
    root = {'value': json.loads(json.dumps(value, ensure_ascii=False))}
    cut = []

    def largest(node, holder, key, label, best):
        if isinstance(node, str):
            weight = size(node)
            if len(node) > 64 and (best[0] is None or weight > best[0][0]):
                best[0] = (weight, holder, key, label)
            return weight
        if isinstance(node, list):
            weight = 2 + sum(largest(item, node, index, label + '[]', best) for index, item in enumerate(node))
            if len(node) > 1 and (best[0] is None or weight > best[0][0]):
                best[0] = (weight, holder, key, label)
            return weight
        if isinstance(node, dict):
            return 2 + sum(size(name) + 1 + largest(item, node, name, (label + '.' if label else '') + name, best) for name, item in node.items())
        return size(node)

    def wrapped():
        note = {'fields': cut[:20], 'fieldsTotal': len(cut), 'note': 'Large lists and text fields have been shortened.' + (' ' + hint if hint else '')}
        current = root['value']
        return dict(current, responseTruncated=note) if isinstance(current, dict) else {'value': current, 'responseTruncated': note}

    for _ in range(400):
        if size(wrapped()) <= limit:
            break
        best = [None]
        largest(root['value'], root, 'value', '', best)
        if best[0] is None:
            break
        _, holder, key, label = best[0]
        current = holder[key]
        if isinstance(current, str) and current.startswith('data:'):
            holder[key] = '[image omitted]'
        else:
            holder[key] = current[:len(current) // 2] + '… [truncated]' if isinstance(current, str) else current[:(len(current) + 1) // 2]
        if (label or '(root)') not in cut:
            cut.append(label or '(root)')
    result = wrapped()
    if size(result) <= limit:
        return result
    return {'responseTruncated': {'fields': ['(all)'], 'fieldsTotal': 1, 'note': 'The response still exceeded the limit after truncation and was omitted.' + (' ' + hint if hint else '')}}


def find_node():
    found = shutil.which('node')
    if found:
        return found
    for candidate in ('/opt/homebrew/bin/node', '/usr/local/bin/node'):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def headless(project, name, arguments, tool, unavailable):
    # Only use the installed extension for this adapter. Never run an arbitrary project script
    # as a side effect of an offline read from an external copy of the adapter.
    script = STATIC_DIR.parent / 'dist/headless.js'
    node = find_node()
    if not node or not script.is_file() or (project / EXTENSION_DIR).resolve() != STATIC_DIR.parent:
        raise unavailable
    body = json.dumps({'project': str(project), 'name': name, 'arguments': arguments}, ensure_ascii=False).encode('utf-8')
    if len(body) > LIMIT:
        raise Rejected('Tool request exceeds 1 MiB', code='REQUEST_TOO_LARGE')
    env = {k: v for k, v in os.environ.items()
           if not k.startswith('NODE_') and (not k.startswith('GIT_') or k == 'GIT_DESK_DATA_DIR')}
    executing = name == 'git_desk_execute' or (name == 'git_desk_prepare' and arguments.get('execute') is True)
    seconds = HEADLESS_EXECUTE_TIMEOUT if executing else min(tool_timeout(tool), HEADLESS_TIMEOUT)
    step, effects = timeout_advice(name, tool)
    try:
        run = subprocess.run([node, str(script)], input=body, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             cwd=str(project), env=env, timeout=seconds)
    except subprocess.TimeoutExpired:
        raise ToolError('Headless call timed out after %s s' % seconds, step, code='TIMEOUT',
                        may_have_side_effects=effects, retry=not effects)
    except OSError as error:
        raise Rejected('Could not start the headless extension: ' + str(error), code=unavailable.code)
    try:
        reply = json.loads(run.stdout) if run.returncode == 0 and len(run.stdout) <= 256 * 1024 else None
    except ValueError:
        reply = None
    if not isinstance(reply, dict) or type(reply.get('ok')) is not bool:
        raise ToolError('Invalid headless response (exit %d)' % run.returncode, step, code='HEADLESS_FAILED',
                        may_have_side_effects=effects, retry=not effects)
    reply['mode'] = 'headless'
    reply['creatorUnavailable'] = unavailable.error
    return reply


def diagnostic_git_env():
    # A caller may be inside an unrelated Git hook or carrying an alternate index.
    return {**{k: v for k, v in os.environ.items() if not k.startswith('GIT_')},
            'GIT_OPTIONAL_LOCKS': '0', 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'}


def submodule_versions(project):
    """Read only local committed/index gitlinks and current checkouts; never follow a replacement directory."""
    entries, gaps = [], []
    limit, deadline = 100, time.monotonic() + 8
    env = diagnostic_git_env()

    def read(repo, args):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError('timeLimit')
        # An unfamiliar checkout can have a very large tree; refuse an incomplete listing.
        with subprocess.Popen(['git', '--no-replace-objects', '-C', str(repo), *args], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env=env) as proc:
            timer = threading.Timer(remaining, proc.kill)
            timer.start()
            try:
                raw = proc.stdout.read(8 * 1024 * 1024 + 1)
                if len(raw) > 8 * 1024 * 1024:
                    proc.kill()
                    raise ValueError('outputLimit')
                if proc.wait():
                    raise ValueError('timeLimit' if time.monotonic() >= deadline else 'gitUnavailable')
                return raw
            finally:
                timer.cancel()

    def head(repo):
        # An empty submodule directory must not be mistaken for its enclosing Git repository.
        prefix, sha = read(repo, ['rev-parse', '--show-prefix', '--verify', 'HEAD']).rstrip(b'\n').split(b'\n', 1)
        if prefix or not re.fullmatch(b'(?:[a-f0-9]{40}|[a-f0-9]{64})', sha):
            raise ValueError('invalidCheckout')
        return sha.decode('ascii')

    def links(repo, sha):
        pins, staged = {}, {}
        for row in read(repo, ['ls-tree', '-rz', sha]).split(b'\0'):
            if row.startswith(b'160000 '):
                header, path = row.split(b'\t', 1)
                pins[path.decode()] = header.split()[2].decode('ascii')
        for row in read(repo, ['ls-files', '--stage', '-z']).split(b'\0'):
            if not row:
                continue
            header, path = row.split(b'\t', 1)
            mode, oid, stage = header.split()
            if mode == b'160000' or stage != b'0':
                staged.setdefault(path.decode(), {})[stage.decode()] = {
                    'mode': mode.decode('ascii'), 'oid': oid.decode('ascii')}
        return pins, staged

    def walk(repo, parent_path, parent_head):
        pins, staged = links(repo, parent_head)
        paths = set(pins) | {p for p, stages in staged.items() if any(x['mode'] == '160000' for x in stages.values())}
        for name in sorted(paths):
            if len(entries) >= limit or time.monotonic() >= deadline:
                raise ValueError('entryLimit' if len(entries) >= limit else 'timeLimit')
            child = repo / name
            rel = (Path(parent_path) / name).as_posix()
            if len(rel.encode()) > 512:
                raise ValueError('pathLimit')
            stages = staged.get(name, {})
            conflict = any(stage != '0' for stage in stages)
            index_pin = stages.get('0', {}).get('oid')
            row = {'path': rel, 'parentPath': parent_path, 'parentHead': parent_head,
                   'committedPin': pins.get(name), 'indexPin': index_pin, 'indexConflict': conflict,
                   'checkoutHead': None, 'matchesCommittedPin': None, 'matchesIndexPin': None}
            entries.append(row)
            if conflict:
                row['conflictStages'] = stages
            try:
                if Path(name).is_absolute() or '..' in Path(name).parts or child.resolve() != child:
                    raise ValueError('unsafeCheckoutPath')
                marker = child / '.git'
                if marker.is_symlink():
                    raise ValueError('symlinkGitMarker')
                if not marker.exists():
                    row['checkoutState'] = 'notCheckedOut'
                    gaps.append({'path': rel, 'reason': 'checkoutMissing; nested entries not inspected'})
                    continue
                current = head(child)
                row.update(checkoutHead=current, checkoutState='checkedOut',
                           matchesCommittedPin=current == pins[name] if name in pins else None,
                           matchesIndexPin=current == index_pin if index_pin and not conflict else None)
                walk(child, rel, current)
            except (OSError, ValueError) as error:
                row.setdefault('checkoutState', 'unavailable')
                if str(error) in ('timeLimit', 'entryLimit', 'pathLimit'):
                    raise
                gaps.append({'path': rel, 'reason': str(error)[:160]})

    try:
        walk(project, '.', head(project))
    except (OSError, ValueError) as error:
        if not gaps or gaps[-1]['reason'] != str(error)[:160]:
            gaps.append({'path': '.', 'reason': str(error)[:160]})
    return {'entries': entries, 'partial': bool(gaps), 'gaps': gaps,
            'coverage': 'Per-path local observations, not atomic. Pins belong to the immediate checked-out parent. '
                        'Null means absent or unknown; a difference can be intentional. No remote, dirty-content or runtime check.'}


def disk_review_policy(extension):
    settings_file = extension / '.cache' / 'agent-settings.json'
    policy = {'settingsFile': str(settings_file)}
    default = {**policy, 'available': True, 'mode': 'strict', 'required': True, 'source': 'default', 'setting': 'default'}
    try:
        settings = json.loads(settings_file.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default
    except (OSError, ValueError) as error:
        return {**policy, 'available': False, 'reason': 'Could not read settings: ' + str(error)[:300]}
    if not isinstance(settings, dict):
        return {**policy, 'available': False, 'reason': 'Expected settings to be a JSON object.'}
    if 'reviewPolicy' in settings and settings['reviewPolicy'] not in ('warn', 'tiered', 'strict'):
        return {**policy, 'available': False, 'reason': 'reviewPolicy must be "warn", "tiered" or "strict".'}
    if 'requireHumanReview' in settings and type(settings['requireHumanReview']) is not bool:
        return {**policy, 'available': False, 'reason': 'requireHumanReview must be a boolean.'}
    if 'reviewPolicy' in settings:
        mode = settings['reviewPolicy']
        return {**policy, 'available': True, 'mode': mode, 'required': mode == 'strict', 'source': 'project', 'setting': 'reviewPolicy'}
    if 'requireHumanReview' in settings:
        required = settings['requireHumanReview']
        return {**policy, 'available': True, 'mode': 'strict' if required else 'tiered', 'required': required,
                'source': 'project', 'setting': 'requireHumanReview'}
    return default


def task_review(extension, runtime, issues):
    report = runtime.get('report') if runtime.get('available') else None
    loaded = report.get('taskReview') if isinstance(report, dict) else None
    if isinstance(loaded, dict):
        review = {**loaded, 'observedBy': 'creator'}
    else:
        review = {'policy': disk_review_policy(extension), 'observedBy': 'disk',
                  'note': 'Only the disk policy is available. Reconnect Creator to verify the live review settings.'}
    policy = review.get('policy')
    if isinstance(policy, dict) and policy.get('available') is False:
        issues.append({'kind': 'review_policy_unreadable', 'reason': str(policy.get('reason', 'unknown'))[:300],
                       'nextStep': 'Check agent-settings.json. This diagnostic never modifies settings.'})
    return review


def diagnose(project, arguments):
    allowed = {'includeGit', 'includeSubmoduleVersions', 'expectedHead', 'expectedCatalogueSha256'}
    if set(arguments) - allowed:
        raise Rejected('Unknown diagnosis arguments: ' + ', '.join(sorted(set(arguments) - allowed)), code='INVALID_REQUEST')
    if 'includeGit' in arguments and type(arguments['includeGit']) is not bool:
        raise Rejected('includeGit must be a boolean', code='INVALID_REQUEST')
    if 'includeSubmoduleVersions' in arguments and type(arguments['includeSubmoduleVersions']) is not bool:
        raise Rejected('includeSubmoduleVersions must be a boolean', code='INVALID_REQUEST')
    if arguments.get('includeSubmoduleVersions') and not arguments.get('includeGit', True):
        raise Rejected('includeSubmoduleVersions requires includeGit', code='INVALID_REQUEST')
    for key in ('expectedHead', 'expectedCatalogueSha256'):
        value = arguments.get(key)
        lengths = (40, 64) if key == 'expectedHead' else (64,)
        if value is not None and (not isinstance(value, str) or len(value) not in lengths or not re.fullmatch('[a-f0-9]+', value)):
            raise Rejected(key + ' must be a full lowercase hex digest', code='INVALID_REQUEST')
    project = project.resolve()
    extension = project / EXTENSION_DIR
    issues = []
    def metadata_text(value):
        return value[:128] if isinstance(value, str) else None
    def read_json(filename):
        try:
            if filename.stat().st_size > 2 * 1024 * 1024:
                raise ValueError('metadata exceeds 2 MiB')
            return json.loads(filename.read_text(encoding='utf-8'))
        except (OSError, ValueError, RecursionError) as error:
            issues.append({'kind': 'metadata_unavailable', 'file': str(filename), 'reason': str(error)[:300]})
            return None
    def digest(filename):
        try:
            if not filename.is_file() or filename.stat().st_size > 4 * 1024 * 1024:
                return None
            return hashlib.sha256(filename.read_bytes()).hexdigest()
        except OSError:
            return None
    package = read_json(project / 'package.json')
    package = package if isinstance(package, dict) else {}
    plugin = read_json(extension / 'package.json')
    plugin = plugin if isinstance(plugin, dict) else {}
    catalogue, _, catalogue_hash = load_catalogue(project)
    adapter_hash = digest(ADAPTER_FILE)
    disk_adapter_hash = digest(extension / 'scripts/git-desk-mcp.py')
    try:
        disk_catalogue_hash = load_catalogue(project, extension / 'static')[2]
    except (OSError, ValueError):
        disk_catalogue_hash = None
        issues.append({'kind': 'project_catalogue_unavailable'})
    groups, unknown = enabled_toolsets()
    current = {'adapterVersion': server_version(), 'loadedAdapterSha256': ADAPTER_LOADED_SHA,
               'adapterMatchesDisk': ADAPTER_LOADED_SHA == adapter_hash,
               'toolsets': sorted(groups), 'unknownToolsets': unknown, 'catalogues': enabled_catalogues(project),
               'visibleToolCount': sum(tool_enabled(tool, groups) for tool in catalogue.values())}
    if not current['adapterMatchesDisk']:
        issues.append({'kind': 'adapter_changed_since_startup', 'nextStep': 'Reconnect the MCP client.'})
    try:
        identity = connection_info(project)
        loaded = identity.get('catalogueSha256')
        if isinstance(loaded, str) and re.fullmatch('[0-9a-f]{64}', loaded):
            current['creatorCatalogueSha256'] = loaded
            current['creatorCatalogueMatches'] = loaded == catalogue_hash
            if loaded != catalogue_hash:
                issues.append({'kind': 'creator_catalogue_mismatch', 'nextStep': 'Verify the installed extension and reload Creator.'})
    except (OSError, ValueError):
        pass
    result = {'schemaVersion': 1, 'observedAt': datetime.now(timezone.utc).isoformat(),
              'session': current, 'machine': {'hostname': platform.node(), 'system': platform.system(), 'architecture': platform.machine()},
              'project': {'path': str(project), 'uuid': metadata_text(package.get('uuid')), 'configuredCreatorVersion': metadata_text(package['creator'].get('version')) if isinstance(package.get('creator'), dict) else None},
              'adapter': {'path': str(Path(__file__).resolve()), 'sha256': adapter_hash, 'projectSha256': disk_adapter_hash,
                          'matchesProject': adapter_hash == disk_adapter_hash if adapter_hash and disk_adapter_hash else None,
                          'catalogueSha256': catalogue_hash, 'projectCatalogueSha256': disk_catalogue_hash,
                          'catalogueMatchesProject': catalogue_hash == disk_catalogue_hash if catalogue_hash and disk_catalogue_hash else None,
                          'toolCount': len(catalogue)},
              'extensionOnDisk': {'version': metadata_text(plugin.get('version'))}, 'issues': issues,
              'projectFiles': {name: digest(project / name) for name in ('package.json', CONFIG_FILE)},
              'coverage': ['No fetch, reload, observer enable, game action or business request.',
                           'Git references are local observations; source/catalogue equality does not prove compiled or live asset freshness.']}
    if arguments.get('includeGit', True):
        git = {}
        commands = {'root': ['rev-parse', '--show-toplevel'], 'head': ['rev-parse', 'HEAD'],
                    'branch': ['branch', '--show-current'], 'upstream': ['rev-parse', '--abbrev-ref', '@{upstream}'],
                    'status': ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
                    'submodules': ['submodule', 'status', '--recursive']}
        for key, command in commands.items():
            try:
                run = subprocess.run(['git', '-C', str(project), *command], capture_output=True, timeout=8,
                                     env=diagnostic_git_env())
                if run.returncode:
                    git[key] = {'available': False, 'exitCode': run.returncode}
                    continue
                text = run.stdout.decode('utf-8', errors='replace')
                if key == 'status':
                    rows = text.split('\0'); entries = []; index = 0
                    while index < len(rows):
                        row = rows[index]; index += 1
                        if not row: continue
                        entry = {'status': row[:2], 'path': row[3:]}
                        if 'R' in row[:2] or 'C' in row[:2]:
                            entry['oldPath'] = rows[index] if index < len(rows) else None
                            index += 1
                        entries.append(entry)
                    git[key] = {'dirty': bool(entries), 'count': len(entries), 'files': entries[:100], 'truncated': len(entries) > 100,
                                'coverage': 'Untracked directories summarized; nested dirty file contents are not captured.'}
                elif key == 'submodules':
                    lines = text.splitlines()
                    git[key] = {'entries': lines[:100], 'truncated': len(lines) > 100,
                                'notAtRecordedCommit': sum(line.startswith('+') for line in lines),
                                'uninitialized': sum(line.startswith('-') for line in lines),
                                'conflicts': sum(line.startswith('U') for line in lines)}
                else:
                    git[key] = text.strip()[:4096]
            except (OSError, subprocess.TimeoutExpired) as error:
                git[key] = {'available': False, 'reason': str(error)[:300]}
        result['git'] = git
        if arguments.get('includeSubmoduleVersions'):
            versions = git['submoduleVersions'] = submodule_versions(project)
            if versions['partial']:
                issues.append({'kind': 'submodule_version_coverage_incomplete', 'details': 'git.submoduleVersions.gaps'})
        if isinstance(git.get('root'), str) and Path(git['root']).resolve() != project:
            issues.append({'kind': 'project_git_root_mismatch', 'nextStep': 'Check the project path. No automatic switching is performed.'})
    else:
        result['git'] = {'omitted': True}
    module_mismatch = False
    try:
        reply = transport(project, 'creator_environment_diagnose', {}, timeout=8)
        result['runtime'] = {'available': reply.get('ok') is True, 'report': reply.get('data')}
        if reply.get('ok') is not True:
            issues.append({'kind': 'runtime_diagnosis_rejected', 'reason': str(reply.get('error', 'unknown'))[:500]})
        else:
            report = reply.get('data') or {}
            extension_info = (report.get('runtime') or {}).get('extension') or {}
            revisions = extension_info.get('moduleRevisions') or {}
            for name in ('scene-tools', 'prefab-diff'):
                status = revisions.get(name, {}).get('status')
                if status == 'mismatch':
                    module_mismatch = True
                elif status != 'match':
                    issues.append({'kind': 'module_revision_unknown', 'module': name})
    except (ValueError, OSError) as error:
        result['runtime'] = {'available': False, 'reason': str(error)[:1000],
                             'nextStep': 'Verify the active Creator project and extension version. No launch or reload was requested.'}
    result['taskReview'] = task_review(extension, result['runtime'], issues)
    result['expectations'] = {}
    for key, actual in [('expectedHead', result['git'].get('head')), ('expectedCatalogueSha256', catalogue_hash)]:
        if key in arguments:
            result['expectations'][key] = {'expected': arguments[key], 'actual': actual,
                                           'matches': actual == arguments[key] if isinstance(actual, str) else None}
    result['partial'] = bool(issues) or not result['runtime']['available'] or any(isinstance(v, dict) and v.get('available') is False for v in result['git'].values())
    result['attentionRequired'] = result['partial'] or module_mismatch or result['adapter']['matchesProject'] is False or result['adapter']['catalogueMatchesProject'] is False or any(v['matches'] is False for v in result['expectations'].values())
    return {'ok': True, 'data': result}


def invoke(project, name, arguments, tool=None):
    if name == 'git_desk_build_provenance':
        allowed = {'packageDir', 'verifyArtifacts', 'fixCommit', 'repo'}
        directory = arguments.get('packageDir')
        if set(arguments) - allowed or not isinstance(directory, str) or not 1 <= len(directory) <= 4096 or '\0' in directory:
            raise Rejected('Provide the local native archive directory as packageDir.', code='INVALID_REQUEST')
        if 'verifyArtifacts' in arguments and type(arguments['verifyArtifacts']) is not bool:
            raise Rejected('verifyArtifacts must be a boolean.', code='INVALID_REQUEST')
        commit = arguments.get('fixCommit')
        repo = arguments.get('repo', '.')
        if commit is not None and (not isinstance(commit, str) or not re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', commit)):
            raise Rejected('fixCommit must be a full lowercase commit SHA.', code='INVALID_REQUEST')
        if (not isinstance(repo, str) or len(repo) > 4096 or re.search(r'[\\:\x00-\x1f\x7f]', repo)
                or (repo != '.' and (Path(repo).is_absolute() or any(p in ('', '.', '..') for p in repo.split('/'))))
                or ('repo' in arguments and commit is None)):
            raise Rejected('Use a project-relative repo path together with fixCommit.', code='INVALID_REQUEST')
        directory = Path(directory).expanduser()
        if not directory.is_absolute():
            directory = project / directory
        native = runpy.run_path(str(Path(__file__).with_name('native_provenance.py')))
        return {'ok': True, 'data': native['inspect'](directory, project, arguments, diagnostic_git_env())}
    if name == 'creator_environment_diagnose':
        return diagnose(project, arguments)
    try:
        return normalize_failure(transport(project, name, arguments, timeout=tool_timeout(tool), tool=tool))
    except Rejected as error:
        if name not in HEADLESS_TOOLS or error.code != 'CREATOR_UNAVAILABLE':
            raise
        return normalize_failure(headless(project, name, arguments, tool, error))


def serve(project, source=None, output=None):
    source = source or sys.stdin.buffer
    output = output or sys.stdout
    output_lock = threading.Lock()
    catalogue_lock = threading.Lock()
    stop = threading.Event()
    signature = catalogue_signature(project)
    catalogue, tools, catalogue_sha = load_catalogue(project)
    state = {'signature': signature, 'catalogue': catalogue, 'tools': tools, 'sha': catalogue_sha, 'ready': False}
    toolsets, unknown_toolsets = enabled_toolsets()
    if unknown_toolsets:
        print('Ignoring unknown GIT_DESK_TOOLSETS groups: ' + ', '.join(unknown_toolsets), file=sys.stderr)

    def emit(payload):
        with output_lock:
            output.write(json.dumps(payload, ensure_ascii=False) + '\n')
            output.flush()

    def refresh():
        # During an upgrade the files may be temporarily absent or incomplete.
        # Keep serving the last validated set until a complete catalogue can be loaded.
        with catalogue_lock:
            try:
                current = catalogue_signature(project)
                if current == state['signature']:
                    return
                loaded = load_catalogue(project)
            except (OSError, ValueError, RecursionError):
                return
            state['signature'] = current
            if loaded[2] == state['sha']:
                return
            state['catalogue'], state['tools'], state['sha'] = loaded
            if state['ready']:
                emit({'jsonrpc': '2.0', 'method': 'notifications/tools/list_changed'})

    def watch():
        while not stop.wait(CATALOGUE_POLL_SECONDS):
            try:
                refresh()
            except (OSError, ValueError):
                return

    readers = threading.BoundedSemaphore(READ_PARALLEL)
    writer = threading.Lock()
    workers = []
    cancelled = set()
    cancel_lock = threading.Lock()

    def respond(payload):
        message_id = payload.get('id') if isinstance(payload, dict) else None
        if type(message_id) in (str, int):
            with cancel_lock:
                if message_id in cancelled:
                    cancelled.discard(message_id)
                    return
        emit(payload)

    queued = deque()
    queue_lock = threading.Lock()

    def cancel(params):
        request = params.get('requestId') if isinstance(params, dict) else None
        if isinstance(request, (str, int)) and not isinstance(request, bool):
            with queue_lock:
                for item in queued:
                    if item[0] == request and type(item[0]) is type(request):
                        queued.remove(item)
                        return
            with cancel_lock:
                cancelled.add(request)

    def call_result(name, arguments, tool, protocol):
        try:
            if not tool_enabled(tool, toolsets):
                raise Rejected('%s is outside the enabled toolsets (%s)' % (name, toolset_of(tool)),
                               NEXT_STEPS['TOOLSET_DISABLED'], code='TOOLSET_DISABLED')
            operation = arguments.get('operation')
            if (name == 'git_desk_prepare' and 'git' not in toolsets and isinstance(operation, dict)
                    and isinstance(operation.get('action'), str) and operation['action'] not in COMMON_ACTIONS):
                raise Rejected('Action %s requires the git toolset' % operation['action'],
                               NEXT_STEPS['TOOLSET_DISABLED'], code='TOOLSET_DISABLED')
            reply = invoke(project, name, arguments, tool)
            if (isinstance(reply, dict) and reply.get('ok') is True and 'data' in reply
                    and len(json.dumps(reply, ensure_ascii=False).encode('utf-8', 'surrogatepass')) > MCP_REPLY_LIMIT):
                reply = {**reply, 'data': fit_reply(reply['data'], MCP_REPLY_LIMIT - 4096,
                                                    'Narrow the query or use the read-only CLI for %s.' % name)}
            result = {'content': [{'type': 'text', 'text': json.dumps(reply, ensure_ascii=False)}], 'isError': reply.get('ok') is not True, 'structuredContent': reply}
        except Exception as error:
            return error_result(error, protocol)
        if protocol == '2025-03-26':
            result.pop('structuredContent')
        return result

    def error_result(error, protocol):
        result = {'content': [{'type': 'text', 'text': str(error)}], 'isError': True, 'structuredContent': failure_reply(error)}
        if protocol == '2025-03-26':
            result.pop('structuredContent')
        return result

    def answer_read(item):
        # A worker keeps its slot while draining the FIFO. The main loop stays available
        # for ping, cancellation and independent calls even when all read slots are busy.
        while item is not None:
            message_id, name, arguments, tool, protocol = item
            try:
                respond({'jsonrpc': '2.0', 'id': message_id, 'result': call_result(name, arguments, tool, protocol)})
            except Exception:
                pass
            finally:
                with queue_lock:
                    item = queued.popleft() if queued else None
                    if item is None:
                        readers.release()

    def start_read(message_id, name, arguments, tool, protocol):
        item = (message_id, name, arguments, tool, protocol)
        with queue_lock:
            if not readers.acquire(blocking=False):
                if len(queued) < READ_QUEUE_LIMIT:
                    queued.append(item)
                    return
                item = None
        if item is None:
            busy = Rejected('Read queue full', 'Reduce simultaneous requests and try again.', code='BUSY')
            respond({'jsonrpc': '2.0', 'id': message_id, 'result': error_result(busy, protocol)})
            return
        threading.Thread(target=answer_read, args=(item,), name='read-call', daemon=True).start()

    def answer_write(message_id, name, arguments, tool, protocol):
        try:
            with writer:
                respond({'jsonrpc': '2.0', 'id': message_id, 'result': call_result(name, arguments, tool, protocol)})
        except (OSError, ValueError):
            pass

    initialized = False
    protocol = VERSIONS[0]
    try:
        while True:
            line = source.readline(FRAME_LIMIT + 1)
            if not line:
                return
            if len(line) > FRAME_LIMIT:
                while line and not line.endswith(b'\n'):
                    line = source.readline(LIMIT + 1)
                respond({'jsonrpc': '2.0', 'id': None, 'error': {'code': -32600, 'message': 'JSON-RPC frame too large'}})
                continue
            message = None
            try:
                message = json.loads(line)
                if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or not isinstance(message.get('method'), str):
                    raise ValueError('Invalid JSON-RPC request')
                method = message['method']
                if 'id' not in message:
                    if method == 'notifications/cancelled':
                        cancel(message.get('params'))
                    elif method == 'notifications/initialized' and initialized and not state['ready']:
                        refresh()
                        state['ready'] = True
                        threading.Thread(target=watch, name='catalogue-watch', daemon=True).start()
                    continue
                if type(message['id']) not in (int, str):
                    raise ValueError('Expected a string or integer request id')
                params = message.get('params', {})
                if not isinstance(params, dict):
                    raise ValueError('params must be an object')
                if method == 'initialize':
                    if initialized or not isinstance(params.get('protocolVersion'), str):
                        raise ValueError('Invalid initialization')
                    initialized = True
                    protocol = params['protocolVersion'] if params['protocolVersion'] in VERSIONS else VERSIONS[0]
                    refresh()
                    instructions = (
                        'Check capabilities, project and context before acting. Preserve unrelated edits and drafts. '
                        'Review paths, plans and authorization before execution. Never repeat an uncertain write. '
                        'The CLI supports read-only calls and full schemas. '
                        'When Creator is offline, headless Git can handle queries and limited text changes. '
                        'HEADLESS_PATHS_REFUSED means the paths require Creator. Never bypass a refusal. '
                        'GIT_DESK_TOOLSETS selects groups before connection. Active groups: ' + ', '.join(sorted(toolsets)) + '. ')
                    instructions += ('Creator 2.4 exposes Git tools only.' if LEGACY else
                                     'Use creator_environment_diagnose to compare session and installed versions. '
                                     'Runtime tools need a connected preview. Project bridge tools need a configured page bridge.')
                    hint = skew_hint(project, state['sha'])
                    if hint:
                        instructions += ' ' + hint
                    result = {'protocolVersion': protocol, 'capabilities': {'tools': {'listChanged': True}},
                              'serverInfo': {'name': 'cocos-git-desk', 'version': server_version()}, 'instructions': instructions}
                elif method == 'ping':
                    result = {}
                elif not state['ready']:
                    raise ValueError('Initialize the MCP session first')
                elif method == 'tools/list':
                    refresh()
                    with catalogue_lock:
                        result = list_page(state['tools'], toolsets, state['sha'], params.get('cursor'))
                elif method == 'tools/call':
                    refresh()
                    catalogue = state['catalogue']
                    name, arguments = params.get('name'), params.get('arguments', {})
                    if name not in catalogue or not isinstance(arguments, dict):
                        raise ValueError('Unknown tool or invalid arguments')
                    tool = catalogue[name]
                    if (tool.get('annotations') or {}).get('readOnlyHint') is True:
                        start_read(message['id'], name, arguments, tool, protocol)
                        continue
                    worker = threading.Thread(target=answer_write, args=(message['id'], name, arguments, tool, protocol), name='write-call', daemon=True)
                    workers = [entry for entry in workers if entry.is_alive()]
                    workers.append(worker)
                    worker.start()
                    continue
                else:
                    respond({'jsonrpc': '2.0', 'id': message['id'], 'error': {'code': -32601, 'message': 'Method not found'}})
                    continue
                reply = {'jsonrpc': '2.0', 'id': message['id'], 'result': result}
            except (ValueError, TypeError, RecursionError) as error:
                reply = {'jsonrpc': '2.0', 'id': message.get('id') if isinstance(message, dict) else None, 'error': {'code': -32602 if isinstance(message, dict) else -32700, 'message': str(error)}}
            respond(reply)
    finally:
        # Wait for every occupied slot, including work already accepted into the queue.
        for _ in range(READ_PARALLEL):
            readers.acquire(timeout=TIMEOUTS['long'])
        for worker in workers:
            worker.join(HEADLESS_EXECUTE_TIMEOUT + 30)
        stop.set()


def action_branches(item):
    for value in ((item.get('inputSchema') or {}).get('properties') or {}).values():
        branches = value.get('oneOf') if isinstance(value, dict) else None
        if not isinstance(branches, list):
            continue
        found = {}
        for branch in branches:
            action = ((branch.get('properties') or {}).get('action') or {}).get('const') if isinstance(branch, dict) else None
            if isinstance(action, str):
                found[action] = branch
        if found:
            return found
    return {}


def command_line(project, command, tool, raw, action=None):
    tools = load_catalogue(project)[0]
    if command == 'tools':
        for name, item in tools.items():
            if not tool or tool in name:
                print(name + '\t' + item['description'].split('. ')[0])
        return 0
    item = tools.get(tool)
    if not item:
        print('Unknown tool: ' + tool, file=sys.stderr)
        return 2
    if command == 'schema':
        result = {key: item[key] for key in ('name', 'description', 'inputSchema')}
        if action is not None:
            branches = action_branches(item)
            if action not in branches:
                print('Unknown action. Available actions: ' + ', '.join(branches), file=sys.stderr)
                return 2
            result = branches[action]
        print(json.dumps(result, ensure_ascii=False))
        return 0
    if (item.get('annotations') or {}).get('readOnlyHint') is not True:
        print('Read-only CLI: %s requires the MCP client. Nothing was sent.' % tool, file=sys.stderr)
        return 2
    try:
        data = sys.stdin.buffer.read(LIMIT + 1) if raw == '-' else (raw or '{}').encode('utf-8')
        if len(data) > LIMIT:
            raise ValueError('CLI arguments exceed 1 MiB')
        arguments = json.loads(data)
        if not isinstance(arguments, dict):
            raise ValueError('Expected a JSON object')
    except (ValueError, RecursionError) as error:
        print('Invalid arguments: ' + str(error), file=sys.stderr)
        return 2
    try:
        reply = invoke(project, tool, arguments, item)
    except Exception as error:
        print(str(error), file=sys.stderr)
        reply = failure_reply(error)
    print(json.dumps(reply, ensure_ascii=False))
    if reply.get('ok') is True:
        return 0
    return 2 if reply.get('mayHaveSideEffects') is False else 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--project', required=True, type=Path)
    parser.add_argument('command', nargs='?', default='serve', choices=('serve', 'tools', 'schema', 'call'))
    parser.add_argument('tool', nargs='?')
    parser.add_argument('arguments', nargs='?')
    parser.add_argument('--action', help='Print the schema for a single Git action')
    args = parser.parse_args()
    if args.command in ('schema', 'call') and not args.tool:
        parser.error(args.command + ' needs a tool name')
    if args.action is not None and args.command != 'schema':
        parser.error('--action only applies to schema')
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
    try:
        if args.command == 'serve':
            serve(args.project.resolve())
        else:
            sys.exit(command_line(args.project.resolve(), args.command, args.tool, args.arguments, args.action))
    except BrokenPipeError:
        pass
