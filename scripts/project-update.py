"""Git Desk adapter for the existing Fork fast-forward workflow."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import signal
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, str(Path(__file__).resolve().parent))
import update_all_current_branches as pipeline

OUTPUT_LIMIT = 8 * 1024 * 1024
WAIT_PROGRESS_INTERVAL = 10
MAX_REPOS = 200
# Git processes started by bounded_run / git_to_file and still running: several at once while read-only checks run in
# parallel. Set add/discard/copy are atomic under the GIL, so the SIGTERM handler can read it without a lock.
ACTIVE = set()
# How often the watcher of a running Git command checks its time and output limits.
WATCH_SECONDS = 0.05
# Read-only per-repository checks (preview fingerprints, the re-check before fetching, branch selection) run in parallel.
READ_WORKERS = max(1, min(4, os.cpu_count() or 1))
EMIT_LOCK = threading.Lock()
# Commands that write the worktree (a fast-forward of a big checkout, LFS smudging, a stash round trip) get far longer than
# queries: killing one halfway leaves a half-updated worktree, which is worse than waiting.
QUERY_SECONDS = 180
WRITE_SECONDS = 900
WRITE_COMMANDS = {'merge', 'switch', 'stash', 'checkout'}
FAST_FORWARD_REPO = None


def stop_child(child):
    if child and child.poll() is None:
        try:
            if os.name == 'posix':
                os.killpg(child.pid, signal.SIGKILL)
            else:
                child.kill()
        except ProcessLookupError:
            pass
        child.wait()


def kill_child(child):
    try:
        if os.name == 'posix':
            os.killpg(child.pid, signal.SIGKILL)
            return
        # Windows: child.kill() only ends git.exe; git-lfs / git-remote-https keep running and hold file locks, so end the tree.
        subprocess.run(['taskkill', '/T', '/F', '/PID', str(child.pid)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (ProcessLookupError, OSError, subprocess.SubprocessError):
        pass
    try:
        child.kill()
    except (ProcessLookupError, OSError):
        pass


def terminate(signum, frame):
    # Kill only, never wait here: the handler runs on the main thread, which may be inside child.wait() holding that
    # Popen's wait lock; a second blocking wait would deadlock and the runner would never exit. Leaving the handler
    # with SystemExit ends that wait, and the killed processes are gone with ours.
    for child in ACTIVE.copy():
        kill_child(child)
    for child in list(pipeline.CHILDREN):
        kill_child(child)
    raise SystemExit(128 + signum)


def bounded_run(args, **options):
    # Git can emit large diffs or authentication errors; keep capture off the heap.
    args = [os.environ.get('GIT_DESK_GIT', 'git'), *args[1:]]
    with tempfile.TemporaryFile(dir=os.environ['GIT_DESK_TEMP']) as out, tempfile.TemporaryFile(dir=os.environ['GIT_DESK_TEMP']) as err:
        child = subprocess.Popen(args, stdout=out, stderr=err, stdin=subprocess.DEVNULL, start_new_session=os.name == 'posix')
        ACTIVE.add(child)
        started = time.monotonic()
        limit = WRITE_SECONDS if WRITE_COMMANDS & set(args[1:]) else QUERY_SECONDS
        # Only report fast-forward waits, not the many read-only Git checks.
        merging = FAST_FORWARD_REPO if 'merge' in args[3:] and '--ff-only' in args[3:] else None
        problem = []
        finished = threading.Event()

        def watch():
            # Limits are checked beside the command instead of by polling it: a polled wait wakes up late (up to tens of
            # milliseconds per command on macOS and Linux), which over hundreds of short Git calls added seconds.
            next_progress = WAIT_PROGRESS_INTERVAL
            while not finished.wait(WATCH_SECONDS):
                elapsed = time.monotonic() - started
                if elapsed > limit:
                    command = 'Git 快进命令' if merging is not None else 'Git 命令'
                    problem.append(pipeline.PipelineError(f'{command}超过 {limit} 秒未结束', '请核对实际状态，不自动重试。'))
                elif os.fstat(out.fileno()).st_size + os.fstat(err.fileno()).st_size > OUTPUT_LIMIT:
                    problem.append(pipeline.PipelineError('Git 输出超过 8 MiB', '检查日志和实际状态，不自动重试。'))
                else:
                    if merging is not None and elapsed >= next_progress:
                        report_merge_wait(merging, int(elapsed))
                        next_progress = elapsed + WAIT_PROGRESS_INTERVAL
                    continue
                kill_child(child)
                return

        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        try:
            child.wait()
            finished.set()
            watcher.join()
            # A command that finished just as the watcher fired was not killed: on POSIX only a SIGKILL exit is a
            # timeout or overflow (the output size is checked again below either way).
            if problem and (os.name != 'posix' or child.returncode == -signal.SIGKILL):
                raise problem[0]
            if os.fstat(out.fileno()).st_size + os.fstat(err.fileno()).st_size > OUTPUT_LIMIT:
                raise pipeline.PipelineError('Git 输出超过 8 MiB', '缩小仓库操作范围后重试。')
            out.seek(0); err.seek(0)
            return subprocess.CompletedProcess(args, child.returncode, out.read(), err.read())
        finally:
            finished.set()
            stop_child(child)
            ACTIVE.discard(child)


def emit(kind, **data):
    for key in ['detail', 'phase', 'branch']:
        if key in data:
            data[key] = str(data[key])[:1000 if key == 'detail' else 200]
    line = json.dumps({'kind': kind, **data}, ensure_ascii=True) + '\n'
    with EMIT_LOCK:
        sys.__stdout__.write(line)
        sys.__stdout__.flush()


def read_head(repo):
    # Thread-safe bounded read: it runs on the watcher of a fast-forward that is still running.
    try:
        code, out, _ = pipeline.run_parallel_git(repo.path, ['rev-parse', '--verify', 'HEAD'], 1)
        return pipeline.decoded(out) if code == 0 else ''
    except OSError:
        return ''


def report_merge_wait(repo, seconds):
    head = read_head(repo)
    if head == repo.target:
        phase = '分支已前进，等待 Git 收尾'
        detail = f'已到 {head[:10]}，Git 尚未退出'
    else:
        phase = '快进更新'
        detail = '分支尚未前进' if head and head == repo.head else '暂无法确认分支位置'
    emit('progress', id=repo.relative, status='running', phase=phase,
         detail=f'{detail} · 已等待 {seconds} 秒', branch=repo.branch)


class StateChangedError(pipeline.PipelineError):
    pass


def fingerprint(repo):
    checks = {}
    for label, args in [('提交', ('rev-parse', 'HEAD')), ('分支', ('symbolic-ref', '--quiet', '--short', 'HEAD')),
                        ('暂存区条目', ('ls-files', '--stage', '-z')), ('索引标记', ('ls-files', '-v', '-z')),
                        ('Git 配置', ('config', '--null', '--list', '--show-origin')),
                        ('本地分支或 Stash', ('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/stash')),
                        # Edits inside a child repository are its own fingerprint: every write here runs with
                        # submodule.recurse=false, and leaving them out spares the parent a scan of every child's worktree.
                        ('工作区状态', ('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'))]:
        data = pipeline.git(repo.path, *args, allowed=(0, 1))
        checks[label] = hashlib.sha256(data).hexdigest()
    operations = []
    # One rev-parse resolves every marker path (one line per --git-path, in order) instead of one process each.
    names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG']
    lines = os.fsdecode(pipeline.git(repo.path, 'rev-parse', *[part for name in names for part in ('--git-path', name)])).splitlines()
    if len(lines) != len(names):
        raise pipeline.PipelineError('无法读取 Git 操作状态', '重新预览后再更新。')
    for name, line in zip(names, lines):
        location = Path(line.strip())
        if not location.is_absolute():
            location = repo.path / location
        if location.exists():
            operations.append(name)
    checks['未完成 Git 操作'] = hashlib.sha256(json.dumps(operations).encode()).hexdigest()
    digest = hashlib.sha256()
    total = 0
    for name in sorted(pipeline.dirty_paths(repo.path)):
        digest.update(name)
        filename = repo.path / os.fsdecode(name)
        if filename.parent.resolve() != filename.parent:
            raise pipeline.PipelineError('改动路径经过符号链接', '先检查路径，避免跨目录读写。')
        if filename.is_symlink():
            digest.update(os.fsencode(os.readlink(filename)))
        elif filename.is_file():
            stat = filename.stat(); total += stat.st_size
            if total > 100 * 1024 * 1024:
                raise pipeline.PipelineError('待保护改动超过 100 MiB', '请先单独保存或提交较大的改动。')
            digest.update(str(stat.st_mode).encode())
            read_bytes = 0
            with filename.open('rb') as stream:
                for chunk in iter(lambda: stream.read(65536), b''):
                    read_bytes += len(chunk)
                    if read_bytes > stat.st_size:
                        raise pipeline.PipelineError('文件在读取期间增长', '重新预览后再更新。')
                    digest.update(chunk)
            after = filename.stat()
            if (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_mode) != (after.st_ino, after.st_size, after.st_mtime_ns, after.st_mode):
                raise pipeline.PipelineError('文件在读取期间变化', '重新预览后再更新。')
        else:
            digest.update(b'directory-or-missing')
    checks['文件内容'] = digest.hexdigest()
    return {'state': hashlib.sha256(json.dumps(checks, sort_keys=True).encode()).hexdigest(), 'checks': checks}


def assert_unchanged(repo, entry, phase):
    current = fingerprint(repo)
    if current['state'] == entry['state']:
        return
    changed = [name for name, value in current['checks'].items() if entry.get('checks', {}).get(name) != value]
    raise StateChangedError(f'仓库 {repo.relative}：{phase}本地状态变化（' + '、'.join(changed) + '）',
                            '保存需要保留的编辑，等待其他 Git 操作结束，再点击“重新读取并预览”，核对新预览后确认；不要直接重试旧计划。')


# Paths shown to Git Desk before anything is written, so Creator checks and pauses only for what the update rewrites.
# Above these limits the list says "unknown" and Git Desk falls back to checking every open scene.
TOUCHED_LIMIT = 5000
TOUCHED_BYTES = 256 * 1024


def touched_list(names):
    names = sorted(names)
    if len(names) > TOUCHED_LIMIT or sum(len(name.encode('utf-8', 'surrogateescape')) + 4 for name in names) > TOUCHED_BYTES:
        return None
    return names


def prefixed(repo, names):
    prefix = '' if repo.relative == '.' else repo.relative + '/'
    return {prefix + os.fsdecode(name) for name in names}


def changed_between(repo, old, new):
    return pipeline.split_z(pipeline.git(repo.path, '--no-replace-objects', 'diff', '--no-renames', '--name-only', '-z', old, new))


def estimate_touched(repo, branch):
    """What the update would probably rewrite, from refs already on disk: the preview does not fetch.

    A superset on purpose: every candidate tip of the target branch, staged paths (stashed with any overlap) and, for a
    detached HEAD, every local edit. Execution recomputes the exact list after fetching and checks Creator again.
    """
    head = pipeline.decoded(pipeline.git(repo.path, 'rev-parse', 'HEAD'))
    target = branch
    if branch:
        upstream = pipeline.decoded(pipeline.git(repo.path, 'rev-parse', '--verify', '--quiet', '--symbolic-full-name', branch + '@{upstream}', allowed=(0, 1, 128)))
        refs = [upstream] if upstream.startswith('refs/remotes/') else []
    else:
        target = pipeline.detached_target(repo.path, repo.relative)[0]
        refs = [f'refs/heads/{target}']
    if not refs:
        refs = [f'refs/remotes/{remote}/{target}' for remote in pipeline.remote_names(repo.path)]
    tips = {tip for tip in (pipeline.ref_sha(repo.path, ref) for ref in refs) if tip}
    if not branch:
        tips |= {tip for tip in (pipeline.ref_sha(repo.path, f'refs/remotes/{remote}/{target}') for remote in pipeline.remote_names(repo.path)) if tip}
    names = set()
    for tip in tips - {head}:
        names |= changed_between(repo, head, tip)
    if names or not branch:
        names |= pipeline.split_z(pipeline.git(repo.path, 'diff', '--cached', '--name-only', '-z'))
    if not branch:
        names |= pipeline.dirty_paths(repo.path)
    return prefixed(repo, names)


def final_tip(repo):
    if repo.action == 'already ahead of upstream':
        return pipeline.ref_sha(repo.path, f'refs/heads/{repo.branch}') if repo.local_branch else repo.target
    return repo.target


def planned_touched(repo):
    """Every path the planned step can rewrite: the move itself, the stash round trip and the set-aside untracked files.
    For a diverged branch Git Desk replays later; the replay ends up between HEAD and the upstream, so that diff covers it."""
    names = changed_between(repo, repo.head, final_tip(repo)) if final_tip(repo) != repo.head else set()
    names |= set(repo.stash_paths) | {os.fsencode(name) for name, _ in repo.cleared}
    if repo.action == 'diverged':
        names |= set(repo.staged) | {local for local in repo.dirty if any(pipeline.overlaps(local, remote) for remote in names)}
    return prefixed(repo, names)


def git_to_file(repo, args, target, limit=120):
    """A Git command whose output goes straight to a file: blobs here can be far larger than the 8 MiB capture."""
    with open(target, 'wb') as out, tempfile.TemporaryFile(dir=os.environ['GIT_DESK_TEMP']) as err:
        child = subprocess.Popen([os.environ.get('GIT_DESK_GIT', 'git'), '-C', str(repo.path), *args], stdout=out, stderr=err,
                                 stdin=subprocess.DEVNULL, start_new_session=os.name == 'posix')
        ACTIVE.add(child)
        try:
            child.wait(timeout=limit)
        except subprocess.TimeoutExpired:
            raise pipeline.PipelineError('Git 读取文件超时', '检查日志和实际状态，不自动重试。')
        finally:
            stop_child(child)
            ACTIVE.discard(child)
        if child.returncode:
            err.seek(0)
            raise pipeline.PipelineError('Git 无法读取文件内容', '检查日志和实际状态。', os.fsdecode(err.read(2000)))


def tree_entries(repo, commit, names):
    found = {}
    for start in range(0, len(names), 100):
        chunk = [os.fsdecode(name) for name in names[start:start + 100]]
        for row in filter(None, pipeline.git(repo.path, '--literal-pathspecs', '--no-replace-objects', 'ls-tree', '-z', '--full-tree', commit, '--', *chunk).split(b'\0')):
            meta, name = row.split(b'\t', 1)
            mode, kind, oid = meta.decode().split(' ')
            found[name] = (mode, kind, oid)
    return found


def unmergeable(repo, names):
    """Paths Git merges as binary (Git LFS, -merge, merge=binary): any edit on both sides conflicts."""
    result = set()
    for start in range(0, len(names), 100):
        chunk = [os.fsdecode(name) for name in names[start:start + 100]]
        tokens = pipeline.git(repo.path, '--literal-pathspecs', 'check-attr', '-z', 'filter', 'merge', 'binary', '--', *chunk).split(b'\0')
        for index in range(0, len(tokens) - 2, 3):
            name, attribute, value = tokens[index:index + 3]
            if (attribute == b'filter' and value == b'lfs') or (attribute == b'merge' and value in (b'unset', b'binary')) or (attribute == b'binary' and value == b'set'):
                result.add(name)
    return result


def restore_conflicts(repo):
    """Paths where restoring the temporary stash after the fast-forward would leave conflict markers.

    The same three-way merge `git stash apply` does, simulated read-only on copies: base is HEAD, one side the update,
    the other the uncommitted edit (worktree and, when staged, the index). Smudged with the repository's own filters, so
    line endings and LFS match what Git would merge. A path replaced by a folder (or back), a deletion on one side and an
    edit on the other, and binary files edited on both sides all count as conflicts.
    """
    if not repo.stash_paths or repo.action == 'diverged':
        return []
    final = final_tip(repo)
    changes = changed_between(repo, repo.head, final)
    candidates = sorted(name for name in changes if any(pipeline.overlaps(name, local) for local in repo.stash_paths))
    conflicts = {name for name in candidates if name not in repo.stash_paths}
    exact = [name for name in candidates if name in repo.stash_paths]
    if not exact:
        return sorted(os.fsdecode(name) for name in conflicts)
    base, update = tree_entries(repo, repo.head, exact), tree_entries(repo, final, exact)

    def staged_oid(name):
        entries = repo.staged[name]
        return entries[0].split(b'\t', 1)[0].split(b' ')[1].decode() if entries else None
    # apply_saved_work: when the update already holds every staged change, only the worktree edits are merged, on top
    # of the original index instead of HEAD.
    staged_names = sorted(repo.staged)
    final_staged = tree_entries(repo, final, staged_names) if staged_names else {}
    incorporated = bool(staged_names) and all(
        len(repo.staged[name]) <= 1 and staged_oid(name) == (final_staged.get(name) or (None, None, None))[2] for name in staged_names)
    binary = unmergeable(repo, exact)
    files = [name for name in exact if os.path.isfile(repo.path / os.fsdecode(name)) and not os.path.islink(repo.path / os.fsdecode(name))]
    worktree = {}
    if files:
        oids = pipeline.decoded(pipeline.git(repo.path, '--literal-pathspecs', 'hash-object', '--', *[os.fsdecode(name) for name in files])).split('\n')
        if len(oids) != len(files):
            raise pipeline.PipelineError('无法核对本地改动内容', '检查 git status 后重试。')
        worktree = dict(zip(files, oids))
    with tempfile.TemporaryDirectory(dir=os.environ['GIT_DESK_TEMP']) as scratch:
        counter = iter(range(1 << 30))

        def smudged(name, oid):
            target = os.path.join(scratch, str(next(counter)))
            git_to_file(repo, ['--no-replace-objects', 'cat-file', '--filters', '--path=' + os.fsdecode(name), oid], target)
            return target

        def clashes(name, mine, copy, old_oid=None, rebased=False):
            old, new = base.get(name), update.get(name)
            if any(entry and entry[1] != 'blob' for entry in (old, new)):
                return True
            old_oid, new_oid = (old_oid if rebased else old and old[2]), new and new[2]
            if mine == old_oid or mine == new_oid or old_oid == new_oid:
                return False
            if not (mine and old_oid and new_oid) or name in binary:
                return True
            ours = copy()
            # merge-file writes the merge into the copy and exits non-zero on any conflict, or on binary content.
            return bounded_run(['git', '-C', str(repo.path), 'merge-file', '-q', ours, smudged(name, old_oid), smudged(name, new_oid)]).returncode != 0

        for name in exact:
            if name in conflicts:
                continue
            location = repo.path / os.fsdecode(name)
            if os.path.lexists(location) and name not in worktree:
                conflicts.add(name)  # a symlink or folder where the update has a file
                continue

            def work_copy(location=location):
                target = os.path.join(scratch, str(next(counter)))
                shutil.copyfile(location, target)
                return target
            if incorporated and name in repo.staged:
                if clashes(name, worktree.get(name), work_copy, staged_oid(name), rebased=True):
                    conflicts.add(name)
                continue
            if clashes(name, worktree.get(name), work_copy):
                conflicts.add(name)
                continue
            if name in repo.staged:
                entries = repo.staged[name]
                if len(entries) > 1 or (entries and not entries[0].split(b'\t', 1)[0].endswith(b' 0')):
                    conflicts.add(name)
                    continue
                staged = staged_oid(name)
                if clashes(name, staged, lambda name=name, staged=staged: smudged(name, staged)):
                    conflicts.add(name)
    return sorted(os.fsdecode(name) for name in conflicts)


# A repository the conflict pre-check stopped can be updated again with one choice per conflict set, made in Git Desk:
# 'remote' takes the update's version of those files, 'mine' keeps the local bytes. Either way the local edits on those
# paths are first saved to a Stash entry that is kept as the backup. The choice binds to the HEAD, the target commit and
# the conflicting files it was made for; anything different stops the repository again with the new list.
CONFLICT_CHOICE_LIMIT = 200


def conflict_choices(expected):
    result = {}
    items = expected.get('resolve') or []
    if not isinstance(items, list) or len(items) > MAX_REPOS:
        raise pipeline.PipelineError('无效的冲突处理选择', '重新读取并预览后再选择。')
    for item in items:
        if (not isinstance(item, dict) or item.get('side') not in ('mine', 'remote') or not isinstance(item.get('id'), str)
                or not isinstance(item.get('files'), list) or not item['files'] or len(item['files']) > CONFLICT_CHOICE_LIMIT
                or not all(isinstance(name, str) and name for name in item['files'])
                or not all(isinstance(item.get(key), str) and len(item[key]) in (40, 64) for key in ('head', 'upstream'))):
            raise pipeline.PipelineError('无效的冲突处理选择', '重新读取并预览后再选择。')
        result[item['id']] = item
    return result


def local_paths(repo, clashing):
    """Local edits (worktree, index, untracked) on or under the conflicting paths: what the backup Stash holds."""
    names = [os.fsencode(name) for name in clashing]
    return sorted(local for local in repo.dirty if any(pipeline.overlaps(local, name) for name in names))


def plain_or_missing(repo, name):
    location = repo.path / os.fsdecode(name)
    return not os.path.lexists(location) or (location.is_file() and not location.is_symlink())


def choice_problem(repo, clashing, choice):
    if choice['head'] != repo.head or choice['upstream'] != final_tip(repo):
        return '选择之后本地提交或远端有了新变化'
    if not set(clashing) <= set(choice['files']):
        return '冲突文件和选择时不一样'
    if choice['side'] == 'mine' and not all(plain_or_missing(repo, name) for name in local_paths(repo, clashing)):
        return '冲突路径上有文件夹或符号链接，“保留我的”只处理普通文件'
    return ''


def backup_note(repo):
    backup = getattr(repo, 'backup', None)
    return f'\n冲突文件的本地改动已备份在 Stash「{backup[1]}」（{backup[0][:12]}），可在 Stash 列表恢复。' if backup else ''


def apply_with_choice(repo):
    """Backs the conflicting local edits up to a kept Stash entry, updates the rest as usual, and for 'mine' puts the
    local bytes back over the updated files. Returns the line added to the success detail."""
    side, clashing = repo.resolve
    label = '保留我的' if side == 'mine' else '用远端的'
    paths = local_paths(repo, clashing)
    if not paths:
        raise pipeline.PipelineError('找不到冲突文件上的本地改动', '重新读取并预览后再选择。此仓库未更新。')
    with tempfile.TemporaryDirectory(dir=os.environ['GIT_DESK_TEMP']) as scratch:
        kept = {}
        if side == 'mine':
            for index, name in enumerate(paths):
                location = repo.path / os.fsdecode(name)
                if not plain_or_missing(repo, name):
                    raise pipeline.PipelineError(f'{os.fsdecode(name)} 不是普通文件', '“保留我的”只处理普通文件；请手动处理。此仓库未更新。')
                if os.path.lexists(location):
                    kept[name] = os.path.join(scratch, str(index))
                    shutil.copy2(location, kept[name])
                else:
                    kept[name] = None
        before = pipeline.ref_sha(repo.path, 'refs/stash')
        message = f'Git Desk 冲突备份（{label}）{repo.relative} {time.strftime("%Y-%m-%d %H:%M:%S")}'
        pipeline.git(repo.path, '--literal-pathspecs', 'stash', 'push', '--include-untracked', '-m', message, '--', *[os.fsdecode(name) for name in paths])
        saved = pipeline.ref_sha(repo.path, 'refs/stash')
        if not saved or saved == before:
            raise pipeline.PipelineError('无法把冲突文件的本地改动备份到 Stash', '此仓库未更新；运行 git status 和 git stash list 核对。')
        repo.backup = (saved, message)
        print(f'[冲突备份] {repo.relative}: {label}；{len(paths)} 个路径的本地改动备份到 Stash {saved[:12]}「{message}」', flush=True)
        # Planned again without the backed-up edits: whatever local work is left goes through the usual stash round trip.
        repo.staged, repo.dirty = pipeline.staged_entries(repo.path), pipeline.dirty_paths(repo.path)
        repo.stash_paths, repo.cleared, repo.rebased_staged, repo.action, repo.skip_reason = set(), [], set(), '', ''
        pipeline.plan_updates([repo], handoff=True)
        problem = repo.skip_reason or ('本地分支已分叉' if repo.action == 'diverged' else '')
        if not problem:
            left = restore_conflicts(repo)
            problem = ('其余本地改动仍会冲突：' + '、'.join(left[:20])) if left else ''
        if problem:
            # Nothing moved yet: the edits go back exactly where they were and the backup entry is removed.
            try:
                pipeline.git(repo.path, 'stash', 'apply', '--index', saved)
            except pipeline.PipelineError as error:
                raise pipeline.PipelineError('备份冲突文件后无法继续更新：' + problem,
                                             f'本地改动没能自动放回，仍在 Stash「{message}」（{saved}）；先核对 git status，再从 Stash 恢复。', error.detail) from error
            pipeline.drop_stash(repo, saved)
            repo.backup = None
            raise pipeline.PipelineError('备份冲突文件后无法继续更新：' + problem, '本地改动已原样放回，此仓库未更新；重新读取并预览后再选择。')
        pipeline.apply_one(repo)
        if side == 'mine':
            for name, copy in kept.items():
                location = repo.path / os.fsdecode(name)
                if location.parent.resolve() != location.parent or location.is_symlink() or location.is_dir():
                    raise pipeline.PipelineError(f'更新后 {os.fsdecode(name)} 不是普通文件，没能写回你的版本', '用 Stash 备份手动恢复。')
                if copy is None:
                    if os.path.lexists(location):
                        os.unlink(location)
                    continue
                location.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(copy, location)
                with open(copy, 'rb') as left, open(location, 'rb') as right:
                    if left.read() != right.read():
                        raise pipeline.PipelineError(f'写回 {os.fsdecode(name)} 后内容不一致', '用 Stash 备份手动恢复。')
    shown = '、'.join(clashing[:5]) + (f' 等 {len(clashing)} 个' if len(clashing) > 5 else '')
    if side == 'mine':
        return f'；冲突文件保留你的版本：{shown}（远端对它们的改动已在新提交里，工作区显示为本地修改）；原改动另备份在 Stash「{message}」'
    return f'；冲突文件改用远端版本：{shown}；原本地改动备份在 Stash「{message}」，需要时可在 Stash 列表恢复'


def parallel_reads(function, items):
    """Read-only per-repository work, several repositories at a time, results in input order. Each item's exception is
    returned in its place instead of raised, so callers report it for that repository as they did sequentially."""
    def guarded(item):
        try:
            return function(item)
        except (pipeline.PipelineError, OSError) as error:
            return error
    if len(items) <= 1 or READ_WORKERS <= 1:
        return [guarded(item) for item in items]
    with ThreadPoolExecutor(max_workers=min(READ_WORKERS, len(items))) as pool:
        return list(pool.map(guarded, items))


def discovery(root):
    repos, missing = pipeline.discover(root)
    if len(repos) + len(missing) > MAX_REPOS:
        raise pipeline.PipelineError('项目仓库超过 200 个', '请拆分项目后操作。')
    return repos, missing


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', required=True)
    parser.add_argument('--execute', action='store_true')
    # --session: preview, then wait for one stdin line. 'stop' (or end of input) ends with nothing written; the snapshot
    # line runs the update right away in this process, which already read every repository's state for the preview.
    parser.add_argument('--session', action='store_true')
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, terminate)
    pipeline.subprocess.run = bounded_run
    root = Path(args.repo).resolve()
    repos, missing = discovery(root)
    if not args.execute:
        preview(root, repos, missing)
        if not args.session:
            return 0
        line = sys.stdin.readline(4 * 1024 * 1024)
        if not line.strip() or line.strip() == 'stop':
            return 0
        # Scope is read again (cheap); repository state is checked once more right before each write, as always.
        repos, missing = discovery(root)
        return execute(root, repos, missing, json.loads(line), recheck=False)
    # Line protocol: the preview snapshot, then after the 'ready' event one more line, 'go' or 'stop'.
    return execute(root, repos, missing, json.loads(sys.stdin.readline(4 * 1024 * 1024)), recheck=True)


def preview(root, repos, missing):
    entries = []
    readable = []

    def read(repo):
        return fingerprint(repo), pipeline.decoded(pipeline.git(repo.path, 'symbolic-ref', '--quiet', '--short', 'HEAD', allowed=(0, 1)))
    # Repositories are only read here, so they are read in parallel; the entries keep the repository order.
    for repo, result in zip(repos, parallel_reads(read, repos)):
        if isinstance(result, pipeline.PipelineError):
            entries.append({'id': repo.relative, 'state': '', 'branch': '', 'detail': str(result)[:1000]})
            continue
        if isinstance(result, OSError):
            raise result
        state, branch = result
        entries.append({'id': repo.relative, **state, 'branch': branch, 'detail': ''})
        readable.append((repo, branch))
    foreseen = None
    if preview_fetch_enabled(root):
        try:
            foreseen = foresee_conflicts([repo for repo, _ in readable])
        except (pipeline.PipelineError, OSError) as error:
            print(f"[预判冲突] 无法联网预判，执行时再检查：{error}", flush=True)
    # After the optional fetch, so the estimate uses the remote refs it brought in.
    touched = set()
    for (repo, _), result in zip(readable, parallel_reads(lambda item: estimate_touched(*item), readable)):
        if isinstance(result, Exception):
            print(f"[预估] {repo.relative}: 无法预估会改到的文件，Creator 按全部场景检查：{result}", flush=True)
            touched = None
            break
        touched |= result
    entries.extend({'id': name, 'state': '', 'branch': '', 'detail': issue[:1000]} for name, issue in missing)
    estimate = touched_list(touched) if touched is not None else None
    emit('preview', root=str(root), entries=entries, **({'touched': estimate} if estimate is not None else {}), **({'fetched': True, 'conflicts': foreseen} if foreseen is not None else {}))


def preview_fetch_enabled(root):
    """git config gitdesk.updatePreviewFetch true: the preview fetches and runs the conflict pre-check, so the confirmation
    already names repositories whose local edits clash with the update. Off by default: the preview then needs the network."""
    value = pipeline.decoded(pipeline.git(root, 'config', '--type=bool', '--get', 'gitdesk.updatePreviewFetch', allowed=(0, 1, 128)))
    return value == 'true'


def foresee_conflicts(repos):
    """Fetch and plan like the update does, writing nothing but remote-tracking refs, and return per repository the files
    the conflict pre-check would stop it on. The update itself repeats all of it after confirmation."""
    found = {}
    print(f"[预判冲突] 并行检查 {len(repos)} 个仓库，{pipeline.probe_remotes(repos)} 个远端查询成功", flush=True)
    refreshed = pipeline.refresh_detached(repos, {})
    usable = []
    for repo in repos:
        try:
            pipeline.select_branches([repo], {}, {}, refreshed)
        except (pipeline.PipelineError, OSError) as error:
            print(f"[预判冲突] {repo.relative}: 无法选择目标分支，跳过预判：{error}", flush=True)
            continue
        if not repo.skip_reason:
            usable.append(repo)
    pipeline.fetch_parallel([repo for repo in usable if pipeline.needs_fetch(repo)])
    for repo in usable:
        try:
            pipeline.plan_updates([repo], handoff=True)
            if repo.skip_reason or not repo.stash_paths or repo.action == 'diverged' or os.environ.get('GIT_DESK_RESTORE_PRECHECK') == 'off':
                continue
            clashing = restore_conflicts(repo)
        except (pipeline.PipelineError, OSError) as error:
            print(f"[预判冲突] {repo.relative}: 无法预判，执行时再检查：{error}", flush=True)
            continue
        if clashing:
            found[repo.relative] = clashing[:CONFLICT_CHOICE_LIMIT]
    return found


def execute(root, repos, missing, expected, recheck):
    """recheck=False only right after this same process previewed: the up-front pass would read the same state again.
    Every repository is still compared with its preview right before anything is written (获取期间)."""
    global FAST_FORWARD_REPO
    entries = expected['entries']
    choices = conflict_choices(expected)
    current_ids = [repo.relative for repo in repos] + [name for name, _ in missing]
    if expected['root'] != str(root) or current_ids != [entry['id'] for entry in entries]:
        raise StateChangedError('预览后项目仓库范围变化', '点击“重新读取并预览”，核对仓库列表后确认；不自动添加仓库。')
    by_id = {entry['id']: entry for entry in entries}
    failed = False
    # Parallel ls-remote first: repositories whose upstream did not move skip the fetch below.
    probed = [repo for repo in repos if by_id[repo.relative]['state']]
    print(f"[检查远端] 并行检查 {len(probed)} 个仓库，{pipeline.probe_remotes(probed)} 个远端查询成功；远端未变化的仓库跳过获取", flush=True)
    for name, issue in missing:
        emit('progress', id=name, status='skipped', phase='未初始化', detail=issue, untouched=True)
    # Branch selection reads local state only (remote checks come from the probe); errors are reported in repository order below.
    selected = {}
    refreshed = pipeline.refresh_detached(probed, {})
    # Each repository's selection only reads that repository, so they run in parallel.
    for repo, error in zip(probed, parallel_reads(lambda repo: pipeline.select_branches([repo], {}, {}, refreshed), probed)):
        if error is not None:
            selected[repo.relative] = error
    moved = [repo for repo in probed if repo.relative not in selected and not repo.skip_reason and pipeline.needs_fetch(repo)]
    moved_ids = {repo.relative for repo in moved}
    # Already current: an attached local branch whose upstream did not move and whose HEAD already is that upstream.
    # Nothing here is fetched, stashed or written, so edits made after the preview cannot be lost and need no re-check.
    current = {repo.relative for repo in probed
               if repo.relative not in selected and repo.relative not in moved_ids and not repo.skip_reason
               and not repo.detached and repo.local_branch and repo.target and repo.target == repo.head}
    # Every repository that may still be written must look exactly as previewed before any fetch starts. Read-only, so in
    # parallel; the first change in repository order is reported, as before.
    checked = [repo for repo in (repos if recheck else []) if by_id[repo.relative]['state'] and repo.relative not in current]
    for error in parallel_reads(lambda repo: assert_unchanged(repo, by_id[repo.relative], '预览后'), checked):
        if error is not None:
            raise error
    for repo in moved:
        emit('progress', id=repo.relative, status='running', phase='并行获取', detail=f'{repo.remote}/{repo.remote_branch}', branch=repo.branch)
    pipeline.fetch_parallel(moved)
    fetched_ids = {repo.relative for repo in moved}
    for repo in moved:
        if not repo.skip_reason:
            emit('progress', id=repo.relative, status='running', phase='等待逐仓更新', detail='远端获取已完成', branch=repo.branch)
    lfs = []
    for repo in probed:
        if repo.relative in selected or repo.skip_reason:
            continue
        try:
            count = pipeline.changed_lfs_paths(repo)
        except pipeline.PipelineError as error:
            print(f"[LFS 预取] {repo.relative}: 无法判断 LFS 改动，快进时按需下载：{error}", flush=True)
            continue
        if count:
            lfs.append(repo)
            emit('progress', id=repo.relative, status='running', phase='并行下载 LFS', detail=f'{count} 个 LFS 文件有更新', branch=repo.branch)
    pipeline.prefetch_lfs(lfs)
    for repo in lfs:
        emit('progress', id=repo.relative, status='running', phase='等待逐仓更新', detail='LFS 预取阶段已结束', branch=repo.branch)
    # Every repository is planned before the first one is written: Git Desk gets the exact list of paths this run can
    # rewrite, checks only those against Creator and pauses asset import only when there is anything to write.
    # Updating one repository changes nothing another one plans with (submodule pointers are not local edits).
    planned = {}
    touched = set()
    for repo in probed:
        if repo.relative in selected or repo.relative in current or repo.skip_reason:
            continue
        try:
            pipeline.plan_updates([repo], handoff=True)
            if not repo.skip_reason and repo.stash_paths and repo.action != 'diverged' and os.environ.get('GIT_DESK_RESTORE_PRECHECK') != 'off':
                try:
                    clashing = restore_conflicts(repo)
                except (pipeline.PipelineError, OSError) as error:
                    clashing = []
                    print(f"[冲突预检] {repo.relative}: 无法预判恢复本地改动是否冲突，照常更新：{error}", flush=True)
                choice = choices.get(repo.relative)
                problem = choice_problem(repo, clashing, choice) if clashing and choice else ''
                if clashing and choice and not problem:
                    repo.resolve = (choice['side'], clashing)
                    print(f"[冲突处理] {repo.relative}: {'保留我的' if choice['side'] == 'mine' else '用远端的'}，{len(clashing)} 个冲突文件", flush=True)
                elif clashing:
                    shown = '、'.join(clashing[:20]) + (f' 等 {len(clashing)} 个' if len(clashing) > 20 else '')
                    choosable = len(clashing) <= CONFLICT_CHOICE_LIMIT
                    if choosable:
                        repo.conflict_info = {'files': clashing, 'head': repo.head, 'upstream': final_tip(repo)}
                    repo.skip_reason = str(pipeline.PipelineError(
                        (f'{problem}，没有按上次的选择处理。' if problem else '') + f'这些文件的本地未提交改动和这次更新改到同一处：{shown}',
                        '为避免把冲突标记写进文件，此仓库没有更新，文件保持原样。'
                        + ('可以在更新结果里选“保留我的”或“用远端的”（都会先把这些文件的本地改动备份到 Stash），也可以' if choosable else '')
                        + '先提交、Stash 或放弃这些文件的改动，再更新一次。其他仓库照常更新。'))
                    print(f"[跳过] {repo.relative}\n  {repo.skip_reason}", flush=True)
            if not repo.skip_reason and touched is not None:
                touched |= planned_touched(repo)
        except (pipeline.PipelineError, OSError) as error:
            planned[repo.relative] = error
    exact = touched_list(touched) if touched is not None else None
    emit('ready', complete=exact is not None, touched=exact or [])
    answer = sys.stdin.readline(64).strip()
    if answer == 'stop':
        # Git Desk found unsaved Creator edits on these paths; nothing was written, the fetch only moved remote refs.
        print('[停止] Creator 里有这次更新会改写的未保存内容，没有写入任何仓库。', flush=True)
        return 3
    for repo in repos:
        entry = by_id[repo.relative]
        fetched = repo.relative in fetched_ids
        # Set just before the first write, so a failure reported with untouched=True provably left files as they were
        # and Git Desk can skip refreshing Creator assets for it.
        wrote = False
        attempted_fast_forward = False
        try:
            if not entry['state']:
                raise pipeline.PipelineError('预览时无法读取此仓库', entry['detail'])
            if repo.relative in selected:
                raise selected[repo.relative]
            if repo.relative in current:
                emit('progress', id=repo.relative, status='success', phase='已完成', detail='已是最新（远端无变化，未获取）', branch=repo.branch, head=repo.head, previous=repo.head)
                continue
            if repo.relative in planned:
                raise planned[repo.relative]
            emit('progress', id=repo.relative, status='running', phase='检查与更新', detail='', branch=repo.branch)
            if repo.skip_reason:
                info = getattr(repo, 'conflict_info', None)
                emit('progress', id=repo.relative, status='skipped' if repo.skip_no_remote else 'failed', phase='未更新', detail=repo.skip_reason, branch=repo.branch, untouched=True,
                     **({'conflicts': info} if info else {}))
                failed = failed or not repo.skip_no_remote
                continue
            # Earlier repositories may have been moved meanwhile; apply_one re-checks HEAD, index and dirty paths again.
            assert_unchanged(repo, entry, '获取期间')
            if repo.action == 'diverged':
                # Git Desk classifies and replays after every fast-forward finished; this repository is left untouched here.
                emit('diverged', id=repo.relative, branch=repo.branch, head=repo.head, upstream=repo.target, trackingRef=repo.remote_ref,
                     previous=repo.previous_target, remote=repo.remote, remoteBranch=repo.remote_branch)
                continue
            emit('progress', id=repo.relative, status='running', phase='临时 Stash 与快进' if repo.stash_paths else '快进更新', detail=f'{repo.branch} → {repo.remote}/{repo.remote_branch}', branch=repo.branch)
            wrote = True
            chosen = ''
            attempted_fast_forward = repo.action in ('fast-forward', 'attach and fast-forward') and repo.head != repo.target
            FAST_FORWARD_REPO = repo if attempted_fast_forward else None
            try:
                if getattr(repo, 'resolve', None):
                    chosen = apply_with_choice(repo)
                else:
                    pipeline.apply_one(repo)
            finally:
                FAST_FORWARD_REPO = None
            head = pipeline.decoded(pipeline.git(repo.path, 'rev-parse', 'HEAD'))
            emit('progress', id=repo.relative, status='success', phase='已完成', detail={'fast-forward': '已快进', 'up to date': '已是最新', 'already ahead of upstream': '本地领先，未回退', 'attach branch': '已附着分支', 'attach and fast-forward': '已附着并快进'}.get(repo.action, repo.action) + ('' if fetched else '（远端无变化，未获取）') + chosen, branch=repo.branch, head=head, previous=repo.head)
        except pipeline.StashRestoreError as error:
            failed = True
            advanced = error.head == repo.target and error.head != repo.head
            phase = '已快进，待恢复本地改动' if advanced else '待恢复本地改动'
            detail = (f"当前有 {len(error.conflicts)} 个未合并路径：" + '、'.join(error.conflicts[:8])) if error.conflicts else '当前索引没有未合并路径，仍需核对暂存与工作文件是否恢复。'
            if error.marked:
                detail = f"{len(error.marked)} 个文件留有冲突标记：" + '、'.join(error.marked[:8]) + '；' + detail
            print(str(error), file=sys.stderr, flush=True)
            emit('progress', id=repo.relative, status='failed', phase=phase, detail=detail + backup_note(repo) + '\n' + str(error),
                 branch=repo.branch, head=error.head, stashOid=error.oid)
        except (pipeline.PipelineError, OSError) as error:
            print(str(error), file=sys.stderr, flush=True)
            failed = True
            note = backup_note(repo)
            head = read_head(repo) if attempted_fast_forward else ''
            if head and head == repo.target:
                phase = '分支已前进，收尾未确认'
                detail = f'HEAD 已到 {head[:10]}；仍需核对工作区、本地改动和 Git 钩子，不要直接重跑。\n{error}'
            elif head and head == repo.head:
                phase = '分支未前进，工作区待核对'
                detail = str(error)
            else:
                phase = '未完成'
                detail = str(error)
            emit('progress', id=repo.relative, status='failed', phase=phase, detail=(note.strip() + '\n' if note else '') + detail,
                 untouched=not wrote, branch=repo.branch, **({'head': head} if head else {}))
    return 2 if failed else 0


def utf8_streams():
    # Git Desk starts this runner with -I -X utf8; -I drops PYTHONIOENCODING, so without -X utf8 (an older launcher,
    # a hand-run copy) the pipes would use the locale code page (GBK on Chinese Windows) and the Chinese log and errors
    # would arrive garbled on the UTF-8 side. stdin carries the JSON snapshot, which may hold non-ASCII paths.
    for stream, errors in ((sys.stdin, 'strict'), (sys.stdout, 'backslashreplace'), (sys.stderr, 'backslashreplace')):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors=errors)
            except (OSError, ValueError):
                pass


if __name__ == '__main__':
    utf8_streams()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = main()
    except Exception as error:
        emit('error', detail=str(error), code='PROJECT_UPDATE_STATE_CHANGED' if isinstance(error, StateChangedError) else '')
        result = 1
    sys.exit(result)
