#!/usr/bin/env python3
"""Fast-forward a repository and its initialized submodules, preserving local work.

Repositories are handled independently. Overlapping changes are stashed by
path, then restored with their staged state after a successful fast-forward.
History divergence and unsafe conflicts are reported without discarding work.
Network steps run in parallel (Fork and Git Desk share them): every remote is
queried with ls-remote first, only moved upstreams are fetched, and the LFS
objects of pending fast-forwards are downloaded before the sequential merges.
Git Desk runs this module with handoff=True: a diverged attached branch is then
handed back to Git Desk, which drops commits already upstream (patch-id
equivalent) and replays the truly local ones when that is safe.
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional


class PipelineError(Exception):
    def __init__(self, reason: str, action: str, detail: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.action = action
        self.detail = detail

    def __str__(self) -> str:
        lines = [f"原因：{self.reason}", f"处理：{self.action}"]
        if self.detail:
            lines.append(f"Git 详情：{self.detail}")
        return "\n  ".join(lines)


SCRIPT_SUFFIXES = (".py", ".pyw", ".js", ".mjs", ".cjs", ".ts", ".sh", ".command", ".cmd", ".bat", ".ps1")


class StashRestoreError(PipelineError):
    def __init__(self, error: PipelineError, oid: str, head: str, conflicts: list[str], marked: Optional[list[str]] = None) -> None:
        self.marked = marked or []
        scripts = [name for name in self.marked if name.lower().endswith(SCRIPT_SUFFIXES)]
        action = f"临时 Stash {oid} 已保留。先查看当前冲突和原 Stash，不要重复应用。"
        if self.marked:
            action += (f" 以下文件留有冲突标记（<<<<<<< / >>>>>>>）：{'、'.join(self.marked[:12])}"
                       f"{' 等' if len(self.marked) > 12 else ''}。")
        if scripts:
            action += (f" 其中 {'、'.join(scripts[:8])} 是脚本，解决前运行会报语法错误（例如启动命令只显示 invalid syntax）。")
        if self.marked:
            action += " 处理：逐个打开文件保留需要的内容并删除冲突标记（确认不需要本地改动时也可恢复为仓库版本），git status 核对后再删除这条 Stash。"
        super().__init__(error.reason, action, error.detail)
        self.oid = oid
        self.head = head
        self.conflicts = conflicts


def conflict_marked(repo: Path, paths: list[str]) -> list[str]:
    """Worktree files that still contain Git conflict markers; read-only and bounded."""
    found = []
    for name in dict.fromkeys(paths):
        path = repo / name
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 8 * 1024 * 1024:
                continue
            with path.open("rb") as stream:
                lines = stream.read().splitlines()
        except OSError:
            continue
        if any(line.startswith((b"<<<<<<< ", b">>>>>>> ")) or line in (b"<<<<<<<", b">>>>>>>") for line in lines):
            found.append(name)
    return found


def git(repo: Path, *args: str, allowed: tuple[int, ...] = (0,)) -> bytes:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode not in allowed:
        detail = result.stderr.decode("utf-8", "replace").strip()
        raise PipelineError(
            f"{repo}: Git 命令执行失败（git {' '.join(args)}）",
            "查看 Git 详情和该仓库的 git status，处理后重新运行。",
            detail or f"退出码 {result.returncode}",
        )
    return result.stdout


def decoded(data: bytes) -> str:
    return os.fsdecode(data).strip()


def split_z(data: bytes) -> set[bytes]:
    return set(filter(None, data.split(b"\0")))


def ref_sha(repo: Path, ref: str) -> Optional[str]:
    value = decoded(git(repo, "rev-parse", "--verify", "--quiet", ref, allowed=(0, 1)))
    return value or None


def is_ancestor(repo: Path, older: str, newer: str) -> bool:
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", older, newer],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode not in (0, 1):
        raise PipelineError(
            f"{repo}: 无法判断两个提交的先后关系",
            "确认提交仍存在且仓库没有损坏，然后重新运行。",
            decoded(result.stderr),
        )
    return result.returncode == 0


def git_config(repo: Path, key: str, config_file: Optional[Path] = None) -> Optional[str]:
    args = ["config"]
    if config_file is not None:
        args.extend(["--file", str(config_file)])
    args.extend(["--get", key])
    value = decoded(git(repo, *args, allowed=(0, 1)))
    return value or None


def refs(repo: Path, namespace: str) -> dict[str, str]:
    output = decoded(git(repo, "for-each-ref", "--format=%(refname) %(objectname)", namespace))
    return dict(line.split(" ", 1) for line in output.splitlines() if line)


def remote_names(repo: Path) -> list[str]:
    return decoded(git(repo, "remote")).splitlines()


PARALLEL_WORKERS = 8
PROBE_TIMEOUT = 60
FETCH_TIMEOUT = 180
LFS_TIMEOUT = 600
PARALLEL_OUTPUT_LIMIT = 8 * 1024 * 1024
# (repository path, remote) -> {refs/heads/name: sha}; filled by probe_remotes, consulted by remote_branch_exists and needs_fetch.
REMOTE_HEADS: dict[tuple[str, str], dict[str, str]] = {}
# Git processes the parallel helpers are running; a caller handling SIGTERM stops them with stop_process.
CHILDREN: set = set()


def stop_process(child: subprocess.Popen) -> None:
    if child.poll() is None:
        try:
            if os.name == "posix":
                os.killpg(child.pid, signal.SIGKILL)
            else:
                # child.kill() only ends git.exe; its git-lfs / git-remote-https children would keep running and holding locks.
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(child.pid)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=10, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                child.kill()
        except (ProcessLookupError, OSError, subprocess.SubprocessError):
            pass
        child.wait()


def run_parallel_git(repo: Path, args: list[str], timeout: float, data: Optional[bytes] = None) -> tuple[Optional[int], bytes, bytes]:
    """Thread-safe Git call with its own process group; code None on timeout or output over 8 MiB."""
    folder = os.environ.get("GIT_DESK_TEMP") or None
    with tempfile.TemporaryFile(dir=folder) as out, tempfile.TemporaryFile(dir=folder) as err:
        child = subprocess.Popen([os.environ.get("GIT_DESK_GIT", "git"), "-C", str(repo), *args], stdout=out, stderr=err,
                                 stdin=subprocess.DEVNULL if data is None else subprocess.PIPE, start_new_session=os.name == "posix")
        CHILDREN.add(child)
        try:
            try:
                if data is None:
                    # A timer stops a command that runs too long; the wait itself blocks, so a finished command is
                    # noticed at once (Popen.wait(timeout) polls on POSIX and wakes up late).
                    expired = threading.Event()

                    def expire() -> None:
                        if child.poll() is None:
                            expired.set()
                            stop_process(child)
                    timer = threading.Timer(timeout, expire)
                    timer.daemon = True
                    timer.start()
                    try:
                        child.wait()
                    finally:
                        timer.cancel()
                    # On POSIX poll() from the timer thread reads None while this thread is inside wait(), so a command
                    # that ended right at the deadline may be marked expired without having been killed.
                    if expired.is_set() and (os.name != "posix" or child.returncode == -signal.SIGKILL):
                        raise subprocess.TimeoutExpired(child.args, timeout)
                else:
                    child.communicate(data, timeout=timeout)
            except subprocess.TimeoutExpired:
                return None, b"", f"超过 {timeout} 秒未完成".encode()
            if os.fstat(out.fileno()).st_size + os.fstat(err.fileno()).st_size > PARALLEL_OUTPUT_LIMIT:
                return None, b"", "Git 输出超过 8 MiB".encode()
            out.seek(0); err.seek(0)
            return child.returncode, out.read(), err.read()
        finally:
            stop_process(child)
            CHILDREN.discard(child)


def parallel(function, items: list) -> list:
    if not items:
        return []
    with ThreadPoolExecutor(max_workers=min(PARALLEL_WORKERS, len(items))) as pool:
        return list(pool.map(function, items))


def list_remote_heads(repo: Path, remote: str) -> Optional[dict[str, str]]:
    """Branch heads of one remote; None when the query fails so callers fall back to the per-repository checks."""
    code, out, _ = run_parallel_git(repo, ["ls-remote", "--heads", "--", remote], PROBE_TIMEOUT)
    if code != 0:
        return None
    heads = {}
    for line in out.decode("utf-8", "surrogateescape").splitlines():
        sha, _, ref = line.partition("\t")
        if ref.startswith("refs/heads/") and sha:
            heads[ref] = sha
    return heads


def probe_remotes(repos: list[Repo]) -> int:
    """Query every remote of every repository in parallel; returns how many answered."""
    pairs = [(repo.path, remote) for repo in repos for remote in remote_names(repo.path)]
    for (path, remote), heads in zip(pairs, parallel(lambda pair: list_remote_heads(*pair), pairs)):
        if heads is not None:
            REMOTE_HEADS[(str(path), remote)] = heads
    return sum(1 for path, remote in pairs if (str(path), remote) in REMOTE_HEADS)


def needs_fetch(repo: Repo) -> bool:
    """False when the probed upstream head already equals the local tracking ref (target taken from it)."""
    repo.previous_target = ref_sha(repo.path, repo.remote_ref) or ""
    heads = REMOTE_HEADS.get((str(repo.path), repo.remote))
    probed = heads.get(f"refs/heads/{repo.remote_branch}") if heads else None
    if probed and repo.previous_target == probed:
        print(f"[跳过获取] {repo.relative}: {repo.remote}/{repo.remote_branch} 远端未变化 {probed[:10]}", flush=True)
        repo.target = probed
        return False
    return True


def fetch_parallel(repos: list[Repo]) -> None:
    """Fetch the moved upstreams concurrently. Fetch only writes each repository's own tracking ref, never HEAD, index
    or files; fast-forwards stay sequential (a moving child shows up in its parent's status)."""
    for repo in repos:
        print(f"[获取] {repo.relative}: {repo.remote}/{repo.remote_branch}", flush=True)
    args = lambda repo: ["fetch", "--no-tags", "--no-recurse-submodules", repo.remote, f"refs/heads/{repo.remote_branch}:{repo.remote_ref}"]
    for repo, (code, _, err) in zip(repos, parallel(lambda repo: run_parallel_git(repo.path, args(repo), FETCH_TIMEOUT), repos)):
        if code == 0:
            repo.target = ref_sha(repo.path, repo.remote_ref) or ""
            if repo.target:
                continue
            error = PipelineError(f"远端分支 {repo.remote}/{repo.remote_branch} 未找到", "确认远端分支仍存在；必要时用 --upstream 指定正确分支。")
        else:
            detail = err.decode("utf-8", "replace").strip()[-2000:] or f"退出码 {code}"
            error = PipelineError(f"无法获取 {repo.remote}/{repo.remote_branch}", "检查网络连接、远端地址和访问权限，并确认该分支仍存在。", detail)
        repo.skip_reason = str(error)
        print(f"[跳过] {repo.relative}\n  {repo.skip_reason}", flush=True)


def changed_lfs_paths(repo: Repo) -> int:
    """Number of paths a pending fast-forward changes that Git LFS stores (filter=lfs)."""
    if not repo.target or repo.target == repo.head or not is_ancestor(repo.path, repo.head, repo.target):
        return 0
    names = git(repo.path, "diff", "--no-renames", "--diff-filter=AMT", "--name-only", "-z", repo.head, repo.target)
    if not names:
        return 0
    code, out, _ = run_parallel_git(repo.path, ["check-attr", "-z", "--stdin", "filter"], PROBE_TIMEOUT, names)
    if code != 0:
        return 0
    fields = out.split(b"\0")
    return sum(1 for index in range(2, len(fields), 3) if fields[index] == b"lfs")


def prefetch_lfs(repos: list[Repo]) -> None:
    """Download the LFS objects of pending fast-forwards concurrently so the sequential merges only check them out.
    Writes only the LFS object store; a failure is reported and the merge downloads on demand as before."""
    for repo, (code, _, err) in zip(repos, parallel(lambda repo: run_parallel_git(repo.path, ["lfs", "fetch", repo.remote, repo.target], LFS_TIMEOUT), repos)):
        if code == 0:
            print(f"[LFS 预取] {repo.relative}: 已下载 {repo.target[:10]} 所需对象", flush=True)
        else:
            detail = err.decode("utf-8", "replace").strip()[-1000:] or f"退出码 {code}"
            print(f"[LFS 预取] {repo.relative}: 未完成，快进时按需下载：{detail}", flush=True)


def remote_branch_exists(repo: Path, remote: str, branch: str) -> bool:
    branch_ref = f"refs/heads/{branch}"
    heads = REMOTE_HEADS.get((str(repo), remote))
    if heads is not None:
        return branch_ref in heads
    result = subprocess.run(
        ["git", "-C", str(repo), "ls-remote", "--exit-code", "--heads", remote, branch_ref],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode == 2:
        return False
    if result.returncode != 0:
        raise PipelineError(
            f"{repo}: 无法查询远端分支 {remote}/{branch}",
            "检查网络连接、远端地址和访问权限后重试。",
            decoded(result.stderr) or f"退出码 {result.returncode}",
        )
    return any(
        line.split()[1:] == [branch_ref]
        for line in decoded(result.stdout).splitlines()
    )


def matching_remote_refs(repo: Path, branch: str) -> list[tuple[str, str]]:
    return [
        (remote, f"refs/remotes/{remote}/{branch}")
        for remote in remote_names(repo)
        if remote_branch_exists(repo, remote, branch)
    ]


def latest_branch(repo: Path, relative: str) -> str:
    output = git(
        repo, "for-each-ref", "--format=%(refname)%00%(committerdate:unix)",
        "refs/heads", "refs/remotes",
    )
    candidates: list[tuple[int, str]] = []
    remotes = sorted(remote_names(repo), key=len, reverse=True)
    for record in filter(None, output.splitlines()):
        ref, timestamp = os.fsdecode(record).split("\0", 1)
        if ref.startswith("refs/heads/"):
            branch = ref[len("refs/heads/"):]
        else:
            branch = ""
            for remote in remotes:
                prefix = f"refs/remotes/{remote}/"
                if ref.startswith(prefix):
                    branch = ref[len(prefix):]
                    break
            if branch == "HEAD":
                continue
        if branch and timestamp:
            candidates.append((int(timestamp), branch))
    if not candidates:
        raise PipelineError(
            f"{relative}: 没有可供切换的本地或远端分支",
            "确认远端已配置且可访问，或用 --branch 路径=分支指定目标分支。",
        )
    newest = max(timestamp for timestamp, _ in candidates)
    branches = {branch for timestamp, branch in candidates if timestamp == newest}
    if len(branches) != 1:
        choices = ", ".join(sorted(branches))
        raise PipelineError(
            f"{relative}: 多个分支的最新提交时间相同（{choices}），无法自动选定",
            f"确认目标分支后，重新运行并加上 --branch {relative}=分支名。",
        )
    return next(iter(branches))


# A detached HEAD is attached to, in this order: the branch .gitmodules names for that submodule, the preferred branch
# (git config gitdesk.preferredBranch, "dev" when unset; set it empty to skip this step), and only then the branch with
# the newest commit. A named branch that exists neither locally nor on a remote is passed over.
PREFERRED_BRANCH_KEY = "gitdesk.preferredBranch"
DEFAULT_PREFERRED_BRANCH = "dev"


def usable_branch_name(repo: Path, branch: Optional[str]) -> bool:
    if not branch or branch.startswith("-"):
        return False
    return decoded(git(repo, "check-ref-format", "--branch", branch, allowed=(0, 128))) == branch


def branch_exists(repo: Path, branch: str) -> bool:
    if ref_sha(repo, f"refs/heads/{branch}"):
        return True
    return any(ref_sha(repo, f"refs/remotes/{remote}/{branch}") for remote in remote_names(repo))


def gitmodules_branch(repo: Path) -> Optional[str]:
    """submodule.<name>.branch from the superproject's .gitmodules for this checkout; "." means the superproject's branch."""
    parent_text = decoded(git(repo, "rev-parse", "--show-superproject-working-tree", allowed=(0, 128)))
    if not parent_text:
        return None
    parent = Path(parent_text)
    modules = parent / ".gitmodules"
    if not modules.is_file():
        return None
    try:
        relative = repo.resolve().relative_to(parent.resolve()).as_posix()
    except ValueError:
        return None
    rows = git(parent, "config", "--file", str(modules), "-z", "--get-regexp", r"^submodule\..*\.path$", allowed=(0, 1))
    for row in filter(None, rows.split(b"\0")):
        key, _, value = row.partition(b"\n")
        if os.fsdecode(value).strip().rstrip("/") != relative:
            continue
        name = os.fsdecode(key)[len("submodule."):-len(".path")]
        branch = git_config(parent, f"submodule.{name}.branch", modules)
        if branch == ".":
            branch = decoded(git(parent, "symbolic-ref", "--quiet", "--short", "HEAD", allowed=(0, 1))) or None
        return branch
    return None


def preferred_branch(repo: Path) -> Optional[str]:
    """Unset: the default ("dev"). Set to an empty value: this step is switched off."""
    result = subprocess.run(["git", "-C", str(repo), "config", "--get", PREFERRED_BRANCH_KEY],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode == 1:
        return DEFAULT_PREFERRED_BRANCH
    if result.returncode != 0:
        raise PipelineError(f"{repo}: 无法读取 {PREFERRED_BRANCH_KEY}", "运行 git config --list 核对配置后重试。", decoded(result.stderr))
    return decoded(result.stdout) or None


def detached_target(repo: Path, relative: str) -> tuple[str, str]:
    """The branch a detached HEAD is attached to, and where that choice came from."""
    for source, branch in (("子模块配置 .gitmodules 指定的分支", gitmodules_branch(repo)),
                           (f"优先分支（git config {PREFERRED_BRANCH_KEY}，未设置时为 {DEFAULT_PREFERRED_BRANCH}）", preferred_branch(repo))):
        if branch and usable_branch_name(repo, branch) and branch_exists(repo, branch):
            return branch, source
        if branch:
            print(f"[选择] {relative}: {source} {branch} 在本地和远端都不存在，跳过")
    return latest_branch(repo, relative), "最新提交所在分支"


def staged_entries(repo: Path) -> dict[bytes, tuple[bytes, ...]]:
    staged = split_z(git(repo, "diff", "--cached", "--name-only", "-z"))
    if not staged:
        return {}
    result: dict[bytes, list[bytes]] = {path: [] for path in staged}
    for entry in filter(None, git(repo, "ls-files", "--stage", "-z").split(b"\0")):
        _, path = entry.split(b"\t", 1)
        if path in result:
            result[path].append(entry)
    return {path: tuple(entries) for path, entries in result.items()}


def dirty_paths(repo: Path) -> set[bytes]:
    paths = split_z(git(repo, "diff", "--cached", "--name-only", "-z"))
    # A child checkout is checked separately; its changed HEAD (a gitlink still 160000 on a real directory) is not a
    # parent file edit. A gitlink replaced by a file or symlink, or deleted, is the user's change and stays dirty.
    # --ignore-submodules=dirty: edits inside a child would only add 160000 rows that are dropped below anyway, and
    # looking for them made Git scan every child's worktree again from the parent (as long as all children together).
    tokens = git(repo, "diff", "--raw", "-z", "--no-renames", "--ignore-submodules=dirty").split(b"\0")
    for index in range(0, len(tokens) - 1, 2):
        if not tokens[index].startswith(b":"):
            break
        old_mode, new_mode, _, _, status = tokens[index][1:].split(b" ")
        path = tokens[index + 1]
        location = repo / os.fsdecode(path)
        if not (old_mode == new_mode == b"160000" and status == b"M" and location.is_dir() and not location.is_symlink()):
            paths.add(path)
    paths |= split_z(git(repo, "ls-files", "--others", "--exclude-standard", "-z"))
    return paths


def overlaps(left: bytes, right: bytes) -> bool:
    return left == right or left.startswith(right + b"/") or right.startswith(left + b"/")


def submodules(repo: Path) -> list[str]:
    config_file = repo / ".gitmodules"
    if not config_file.is_file():
        return []
    output = git(
        repo, "config", "-z", "--file", str(config_file),
        "--get-regexp", r"^submodule\..*\.path$", allowed=(0, 1),
    )
    result = []
    for record in filter(None, output.split(b"\0")):
        _, path = record.split(b"\n", 1)
        result.append(os.fsdecode(path))
    return result


@dataclass
class Repo:
    path: Path
    relative: str
    head: str = ""
    detached: bool = False
    branch: str = ""
    local_branch: bool = False
    remote: str = ""
    remote_branch: str = ""
    remote_ref: str = ""
    target: str = ""
    previous_target: str = ""
    staged: dict[bytes, tuple[bytes, ...]] = field(default_factory=dict)
    dirty: set[bytes] = field(default_factory=set)
    stash_paths: set[bytes] = field(default_factory=set)
    # (path, same): untracked local copies of files the fast-forward adds; set aside instead of stashed.
    cleared: list = field(default_factory=list)
    rebased_staged: set[bytes] = field(default_factory=set)
    action: str = ""
    skip_reason: str = ""
    skip_no_remote: bool = False


def discover(root: Path) -> tuple[list[Repo], list[tuple[str, str]]]:
    repos: list[Repo] = []
    skipped: list[tuple[str, str]] = []
    visited: set[Path] = set()

    def visit(path: Path, relative: str, parent: Optional[str]) -> None:
        resolved = path.resolve()
        if resolved in visited or os.path.commonpath((root, resolved)) != str(root):
            if parent is None:
                raise PipelineError(f"仓库路径无效：{path}", "用 --repo 指定现有 Git 仓库中的路径。")
            skipped.append((relative, str(PipelineError(
                "子模块路径无效或重复", "检查 .gitmodules 中的 path 配置。",
            ))))
            return
        if len(visited) >= 200:
            raise PipelineError('项目仓库超过 200 个', '拆分项目后操作。')
        visited.add(resolved)
        try:
            actual_root = decoded(git(path, "rev-parse", "--show-toplevel"))
        except PipelineError as error:
            if parent is None:
                raise
            skipped.append((relative, str(PipelineError(
                "子模块未初始化或无法读取",
                "到其父仓库核对路径与 Git 状态，再初始化该子模块。",
                error.detail,
            ))))
            return
        if Path(actual_root).resolve() != resolved:
            if parent is None:
                raise PipelineError(f"仓库根目录与 {root} 不一致", "核对 --repo 指向的仓库路径。")
            skipped.append((relative, str(PipelineError(
                "子模块路径指向其他仓库或尚未初始化",
                "到其父仓库核对 .gitmodules 和 Git 状态，再初始化该子模块。",
            ))))
            return
        repos.append(Repo(resolved, relative))
        for child_path in submodules(resolved):
            child = resolved / child_path
            try:
                child_relative = child.relative_to(root).as_posix()
            except ValueError:
                skipped.append((f"{relative}/{child_path}", str(PipelineError(
                    "子模块路径超出主仓库", "检查 .gitmodules 中的 path 配置。",
                ))))
                continue
            visit(child, child_relative, relative)

    visit(root, ".", None)
    return repos, skipped


def assignments(values: list[str], option: str) -> dict[str, str]:
    result = {}
    for value in values:
        if "=" not in value:
            raise PipelineError(f"参数 {option} 格式不正确：{value}", f"使用 {option} 路径=值；主仓库路径写作 .。")
        path, selected = value.split("=", 1)
        key = Path(path).as_posix().rstrip("/") or "."
        if key in result or not selected:
            raise PipelineError(f"参数 {option} 的路径重复或值为空：{value}", "每个仓库只指定一次，并填写非空的值。")
        result[key] = selected
    return result


def checked_out_elsewhere(repo: Repo) -> Optional[str]:
    current_path = ""
    # 子模块设置了 core.worktree 时，主工作区会以 gitdir 路径列出，需一并视为当前工作区。
    own_paths = {repo.path, Path(decoded(git(repo.path, "rev-parse", "--absolute-git-dir"))).resolve()}
    for line in decoded(git(repo.path, "worktree", "list", "--porcelain")).splitlines():
        if line.startswith("worktree "):
            current_path = line[len("worktree "):]
        elif line == f"branch refs/heads/{repo.branch}":
            if Path(current_path).resolve() not in own_paths:
                return current_path
    return None


INDEX_LOCK_WAIT = 3.0


def held_index_lock(repo: Path, wait: float = INDEX_LOCK_WAIT) -> Optional[str]:
    """The index.lock still there after a short wait, with its age; None when there is none. A lock that a quick
    git status elsewhere holds goes away within the wait. Never deleted here: only the user knows nothing is writing."""
    location = Path(decoded(git(repo, "rev-parse", "--git-path", "index.lock")))
    if not location.is_absolute():
        location = repo / location
    deadline = time.monotonic() + wait
    while True:
        try:
            created = location.stat().st_mtime
        except FileNotFoundError:
            return None
        if time.monotonic() >= deadline:
            minutes = max(0, int((time.time() - created) // 60))
            return f"{location}（{minutes} 分钟前创建）" if minutes else f"{location}（刚刚创建）"
        time.sleep(0.2)


def gitmodules_entries(repo: Path, revision: str) -> Optional[dict[str, str]]:
    result = subprocess.run(["git", "-C", str(repo), "config", "--blob", f"{revision}:.gitmodules", "-z", "--list"],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode != 0:
        return None
    entries: dict[str, str] = {}
    for row in filter(None, result.stdout.split(b"\0")):
        key, _, value = row.partition(b"\n")
        name = os.fsdecode(key)
        if name in entries:
            return None  # a repeated key is unusual enough to leave to the user
        entries[name] = os.fsdecode(value)
    return entries


def gitmodules_layout_kept(repo: Path, before: str, after: str) -> bool:
    """True when .gitmodules changes only submodule URLs or tracked branches: same submodules, same paths and every
    other setting unchanged, so no submodule appears, disappears or moves."""
    old, new = gitmodules_entries(repo, before), gitmodules_entries(repo, after)
    if old is None or new is None:
        return False
    def layout(entries: dict[str, str]) -> dict[str, str]:
        return {key: value for key, value in entries.items()
                if not (key.startswith("submodule.") and (key.endswith(".url") or key.endswith(".branch")))}
    def names(entries: dict[str, str]) -> set[str]:
        return {key[len("submodule."):key.rindex(".")] for key in entries if key.startswith("submodule.") and key.count(".") >= 2}
    return layout(old) == layout(new) and names(old) == names(new)


def refresh_one(repo: Repo) -> tuple[Optional[int], bytes, bytes]:
    return run_parallel_git(repo.path, ["fetch", "--all", "--prune", "--no-tags", "--no-recurse-submodules"], FETCH_TIMEOUT)


def refresh_detached(repos: list[Repo], overrides: dict[str, str]) -> dict[str, tuple[Optional[int], bytes, bytes]]:
    """Fetch every remote of each detached repository without --branch, all repositories together (they used to wait
    for one another), before a branch is picked. Fetch writes only remote-tracking refs, never HEAD, index or files."""
    refresh = [repo for repo in repos if repo.relative not in overrides
               and not git(repo.path, "symbolic-ref", "--quiet", "--short", "HEAD", allowed=(0, 1)).strip()]
    for repo in refresh:
        print(f"[获取] {repo.relative}: 刷新全部远端分支", flush=True)
    return dict(zip((repo.relative for repo in refresh), parallel(refresh_one, refresh)))


def select_branches(repos: list[Repo], overrides: dict[str, str], upstreams: dict[str, str],
                    refreshed: Optional[dict[str, tuple[Optional[int], bytes, bytes]]] = None) -> None:
    known_paths = {repo.relative for repo in repos}
    unknown = (set(overrides) | set(upstreams)) - known_paths
    if unknown:
        raise PipelineError(
            f"参数中的仓库路径未找到：{', '.join(sorted(unknown))}",
            "使用相对主仓库的路径；主仓库写作 .，子模块路径可查看 .gitmodules。",
        )
    if refreshed is None:
        refreshed = refresh_detached(repos, overrides)
    for repo in repos:
        repo.head = decoded(git(repo.path, "rev-parse", "HEAD"))
        attached = decoded(git(repo.path, "symbolic-ref", "--quiet", "--short", "HEAD", allowed=(0, 1)))
        repo.detached = not bool(attached)
        if attached:
            configured = overrides.get(repo.relative)
            if configured and configured != attached:
                raise PipelineError(
                    f"{repo.relative}: 当前已在 {attached} 分支，但 --branch 指定了 {configured}",
                    "移除该 --branch 参数；需要切换分支时先自行确认工作区并切换。",
                )
            repo.branch = attached
        elif repo.relative in overrides:
            repo.branch = overrides[repo.relative]
        else:
            code, _, err = refreshed.get(repo.relative) or refresh_one(repo)
            if code != 0:
                raise PipelineError(
                    f"{repo.relative}: 刷新远端分支失败，尚未选择目标分支",
                    "检查网络连接、远端地址和访问权限后重试。",
                    err.decode("utf-8", "replace").strip()[-2000:] or f"退出码 {code}",
                )
            repo.branch, source = detached_target(repo.path, repo.relative)
            print(f"[选择] {repo.relative}: 游离 HEAD -> {source} {repo.branch}")
        local_ref = f"refs/heads/{repo.branch}"
        repo.local_branch = ref_sha(repo.path, local_ref) is not None
        if not repo.local_branch and not repo.detached:
            raise PipelineError(
                f"{repo.relative}: 当前分支 {repo.branch} 的本地引用不存在",
                "检查 git status 和 git branch，修复仓库引用后重试。",
            )
        if repo.detached:
            holder = checked_out_elsewhere(repo) if repo.local_branch else None
            if holder:
                raise PipelineError(
                    f"{repo.relative}: 目标分支 {repo.branch} 已在另一工作树中使用：{holder}",
                    "先在该工作树切换到其他分支，或在该工作树中完成更新。",
                )

        remote_branch_checked = False
        if repo.relative in upstreams:
            value = upstreams[repo.relative]
            if ":" not in value:
                raise PipelineError(
                    f"{repo.relative}: --upstream 格式不正确：{value}",
                    f"使用 --upstream {repo.relative}=远端名:分支名。",
                )
            repo.remote, repo.remote_branch = value.split(":", 1)
            if not repo.remote or not repo.remote_branch or repo.remote not in remote_names(repo.path):
                raise PipelineError(
                    f"{repo.relative}: 指定的上游 {value} 无效或远端不存在",
                    "运行 git remote -v 核对远端名，并确认分支名后重试。",
                )
        else:
            configured_remote = git_config(repo.path, f"branch.{repo.branch}.remote") if repo.local_branch else None
            configured_merge = git_config(repo.path, f"branch.{repo.branch}.merge") if repo.local_branch else None
            if configured_remote or configured_merge:
                if not configured_remote or not configured_merge or not configured_merge.startswith("refs/heads/"):
                    raise PipelineError(
                        f"{repo.relative}: 分支 {repo.branch} 的上游配置不完整或不受支持",
                        f"检查 git branch -vv，或用 --upstream {repo.relative}=远端名:分支名明确指定。",
                    )
                repo.remote = configured_remote
                repo.remote_branch = configured_merge[len("refs/heads/"):]
            else:
                matches = matching_remote_refs(repo.path, repo.branch)
                if not matches:
                    repo.skip_no_remote = True
                    repo.skip_reason = f"远端不存在分支 {repo.branch}，跳过 pull，保留当前分支和本地改动。"
                    continue
                if len(matches) != 1:
                    found = ", ".join(remote for remote, _ in matches)
                    raise PipelineError(
                        f"{repo.relative}: 无法唯一确定 {repo.branch} 的上游远端（匹配：{found}）",
                        f"确认远端分支后，用 --upstream {repo.relative}=远端名:分支名指定。",
                    )
                repo.remote = matches[0][0]
                repo.remote_branch = repo.branch
                remote_branch_checked = True
            if repo.remote not in remote_names(repo.path) or repo.remote == ".":
                raise PipelineError(
                    f"{repo.relative}: 上游远端 {repo.remote} 不可用",
                    "运行 git remote -v 核对远端；修复跟踪配置或用 --upstream 指定可用远端。",
                )
        repo.remote_ref = f"refs/remotes/{repo.remote}/{repo.remote_branch}"
        if not remote_branch_checked and not remote_branch_exists(repo.path, repo.remote, repo.remote_branch):
            repo.skip_no_remote = True
            repo.skip_reason = f"远端不存在分支 {repo.remote}/{repo.remote_branch}，跳过 pull，保留当前分支和本地改动。"
            continue
        repo.staged = staged_entries(repo.path)
        repo.dirty = dirty_paths(repo.path)
        if git(repo.path, "ls-files", "--unmerged", "-z"):
            repo.skip_reason = str(PipelineError(
                "暂存区存在未解决的冲突", "先运行 git status，解决冲突并完成当前 Git 操作后重试。",
            ))
        lock = held_index_lock(repo.path)
        if lock:
            repo.skip_reason = str(PipelineError(
                f"仓库索引被锁住：{lock}",
                "另一个 Git 程序（Fork、终端、编辑器插件）可能正在写这个仓库，或者上次 Git 异常退出留下了这个锁文件。"
                "确认没有 Git 程序在运行后删除它，再重新更新。此仓库未改动。",
            ))
        state_files = ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply")
        # One rev-parse prints one line per --git-path, in order.
        locations = decoded(git(repo.path, "rev-parse", *[part for name in state_files for part in ("--git-path", name)])).splitlines()
        if len(locations) != len(state_files):
            raise PipelineError(f"{repo.relative}: 无法读取 Git 操作状态", "运行 git status 核对仓库后重试。")
        for state_file, location in zip(state_files, locations):
            state_path = Path(location)
            if not state_path.is_absolute():
                state_path = repo.path / state_path
            if state_path.exists():
                repo.skip_reason = str(PipelineError(
                    f"正在进行 Git 操作（{state_file}）",
                    "先运行 git status，完成或中止该操作后重试。",
                ))


def fetch_targets(repos: list[Repo]) -> list[Repo]:
    """Fetch every moved upstream in parallel; returns the fetched repositories."""
    for repo in repos:
        if repo.skip_reason:
            print(f"[跳过] {repo.relative}\n  {repo.skip_reason}")
    moved = [repo for repo in repos if not repo.skip_reason and needs_fetch(repo)]
    fetch_parallel(moved)
    return moved


def plan_updates(repos: list[Repo], handoff: bool = False) -> None:
    """With handoff, a diverged attached branch gets action "diverged" instead of an error; nothing is stashed for it."""
    for repo in repos:
        if repo.skip_reason:
            continue
        errors = []
        branch_tip = ref_sha(repo.path, f"refs/heads/{repo.branch}") if repo.local_branch else repo.target
        assert branch_tip is not None
        if not is_ancestor(repo.path, branch_tip, repo.target):
            if is_ancestor(repo.path, repo.target, branch_tip):
                repo.action = "already ahead of upstream"
            elif handoff and not repo.detached and repo.local_branch:
                repo.action = "diverged"
            else:
                errors.append(str(PipelineError(
                    f"本地 {repo.branch} 与 {repo.remote}/{repo.remote_branch} 已分叉，无法快进",
                    "先在 Fork 查看两侧提交，确定合并或变基方式；本命令不会自动改写历史。",
                )))
        elif branch_tip == repo.target:
            repo.action = "attach branch" if repo.detached else "up to date"
        else:
            repo.action = "attach and fast-forward" if repo.detached else "fast-forward"

        final_tip = branch_tip if repo.action == "already ahead of upstream" else repo.target
        if repo.detached and not git(
            repo.path, "for-each-ref", f"--contains={repo.head}", "--format=%(refname)",
            "refs/heads", "refs/remotes", "refs/tags",
        ):
            errors.append(str(PipelineError(
                f"当前游离提交 {repo.head[:12]} 没有分支或标签保留",
                f"先为该提交创建保留分支，再用 --branch {repo.relative}=目标分支明确指定要切换的分支。",
            )))
        changes = split_z(git(repo.path, "diff", "--no-renames", "--name-only", "-z", repo.head, final_tip))
        if b".gitmodules" in changes and gitmodules_layout_kept(repo.path, repo.head, final_tip):
            print(f"[子模块配置] {repo.relative}: .gitmodules 只改了子模块地址或跟踪分支，照常更新；"
                  "已初始化的子模块仍用原来的远端地址，需要切到新地址时运行 git submodule sync", flush=True)
        elif b".gitmodules" in changes:
            errors.append(str(PipelineError(
                "目标分支修改了 .gitmodules，子模块布局可能变化",
                "先单独处理主仓库的 .gitmodules 和子模块布局，再重新运行更新命令。",
            )))
        # A diverged branch is not fast-forwarded here; Git Desk refuses uncommitted changes on its incoming paths instead.
        collisions = set() if repo.action == "diverged" else {local for local in repo.dirty if any(overlaps(local, remote) for remote in changes)}
        if repo.action in ("fast-forward", "attach and fast-forward") and collisions:
            # Untracked local files where the target adds a file can never come back from a stash ("already exists"):
            # the ones that are safe to clear give way, the rest stop the repository before anything moves.
            added = split_z(git(repo.path, "diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", repo.head, final_tip))
            untracked = split_z(git(repo.path, "ls-files", "--others", "--exclude-standard", "-z"))
            try:
                repo.cleared = clearable_untracked(repo.path, repo.head, final_tip)
            except PipelineError as error:
                # Only this repository is skipped; the others still update.
                errors.append(str(error))
            cleared = {os.fsencode(name) for name, _ in repo.cleared}
            stuck = sorted(os.fsdecode(path) for path in (collisions & untracked & added) - cleared)
            if stuck:
                shown = "、".join(stuck[:20]) + (f" 等 {len(stuck)} 个" if len(stuck) > 20 else "")
                errors.append(str(PipelineError(
                    f"远端新增的文件在本地已有内容不同的同名未跟踪文件：{shown}",
                    "这些文件不会被覆盖；可在工作区右键选“保存所选到 Stash”（包含未跟踪文件），备份后重新更新。此仓库未改动。",
                )))
            if repo.staged:
                # A staged addition also occupies an incoming path. Applying its index patch after fast-forward
                # can fail even when Git can stash it and move the branch without conflicts.
                staged_added = split_z(git(repo.path, "diff", "--cached", "--no-renames", "--diff-filter=A", "--name-only", "-z"))
                staged_stuck = sorted(os.fsdecode(path) for path in staged_added & collisions & added)
                # Preserve apply_saved_work's safe route when the upstream already contains the entire staged delta.
                names = [os.fsdecode(path) for path in sorted(repo.staged)] if staged_stuck else []
                if staged_stuck and any(git(repo.path, "--literal-pathspecs", "diff", "--cached", "--raw", "--no-ext-diff",
                                           "--no-textconv", "--no-renames", final_tip, "--", *names[start:start + 100])
                                        for start in range(0, len(names), 100)):
                    shown = "、".join(staged_stuck[:20]) + (f" 等 {len(staged_stuck)} 个" if len(staged_stuck) > 20 else "")
                    errors.append(str(PipelineError(
                        f"远端新增的文件与本地已暂存的同名新增文件重叠：{shown}",
                        "请核对改动，使用“保存所选到 Stash”备份后重新更新；不要直接将同名文件恢复到新版本。此仓库未改动。",
                    )))
            collisions -= cleared
        if repo.detached and repo.head != branch_tip:
            collisions |= repo.dirty - {os.fsencode(name) for name, _ in repo.cleared}
        if collisions:
            repo.stash_paths = collisions | set(repo.staged)
            repo.rebased_staged = {
                path for path in repo.staged if any(overlaps(path, remote) for remote in changes)
            }
            gitlinks = {
                path for entry in filter(None, git(repo.path, "ls-files", "--stage", "-z").split(b"\0"))
                for metadata, path in (entry.split(b"\t", 1),)
                if metadata.startswith(b"160000 ")
            }
            unsafe = repo.stash_paths & gitlinks
            if unsafe:
                paths = ", ".join(os.fsdecode(path) for path in sorted(unsafe))
                errors.append(str(PipelineError(
                    f"子模块指针或子模块路径上的未提交改动与更新冲突，无法安全暂存：{paths}",
                    "先核对这些子模块指针改动的归属（含把子模块替换成文件或删除），并在当前仓库手动处理后重试。",
                )))
        if errors:
            repo.skip_reason = "\n  ".join(errors)
            print(f"[跳过] {repo.relative}\n  {repo.skip_reason}")
        else:
            actions = {
                "already ahead of upstream": "本地已领先上游",
                "attach branch": "切换到分支",
                "up to date": "已是最新",
                "attach and fast-forward": "切换并快进",
                "fast-forward": "快进",
                "diverged": "已分叉，交给 Git Desk 去重同步",
            }
            suffix = f"；临时暂存并恢复 {len(repo.stash_paths)} 个路径" if repo.stash_paths else ""
            if repo.cleared:
                suffix += f"；{len(repo.cleared)} 个本地未跟踪副本为远端新增文件让路"
            print(f"[计划] {repo.relative}: {repo.branch} <- {repo.remote}/{repo.remote_branch}：{actions[repo.action]}{suffix}")


def verify_stage(repo: Repo, rebased: bool = False) -> None:
    after = staged_entries(repo.path)
    for path, entries in repo.staged.items():
        if rebased and path in repo.rebased_staged:
            continue
        if after.get(path) != entries:
            raise PipelineError(
                f"暂存区内容已变化：{os.fsdecode(path)}",
                "在该仓库运行 git status 核对暂存改动；确认改动归属后重新运行。",
            )


def stash_ref(repo: Repo, oid: str) -> Optional[str]:
    output = decoded(git(repo.path, "stash", "list", "--format=%gd:%H"))
    for line in output.splitlines():
        ref, sha = line.split(":", 1)
        if sha == oid:
            return ref
    return None


def drop_stash(repo: Repo, oid: str) -> None:
    ref = stash_ref(repo, oid)
    if ref:
        try:
            git(repo.path, "stash", "drop", ref)
        except PipelineError as error:
            raise PipelineError(
                "更新和本地改动恢复已完成，但临时 stash 未能自动清理",
                f"先核对 git status 和 git stash list；确认无误后手动清理 stash {oid}。",
                error.detail,
            ) from error
    else:
        print(
            f"[保留暂存] {repo.relative}: 未找到本次临时 stash {oid}；"
            "运行 git stash list 核对，确认工作区已恢复后再手动清理。"
        )


def apply_saved_work(repo: Repo, saved: str) -> None:
    staged_delta = set(split_z(git(repo.path, "diff", "--no-renames", "--name-only", "-z", saved + "^1", saved + "^2"))) if repo.staged else set()
    paths = [os.fsdecode(n) for n in repo.staged] if staged_delta == set(repo.staged) else []
    compare = ("--literal-pathspecs", "diff", "--raw", "--no-ext-diff", "--no-textconv", "--no-renames")
    if not paths or git(repo.path, *compare, saved + "^2", "HEAD", "--", *paths) or git(
            repo.path, *compare, "--cached", saved + "^2", "--", *paths):
        git(repo.path, "stash", "apply", "--index", saved)
        return

    # 上游已经包含全部原暂存改动。以原索引为三方基点，只合并余下的工作文件改动。
    # 临时对象没有引用，不移动分支或 refs/stash；失败时原 Stash 始终可用。
    parents = decoded(git(repo.path, "rev-list", "--parents", "-n", "1", saved)).split()
    if len(parents) not in (3, 4):
        raise PipelineError("无法核对临时 Stash 的父提交", "请核对保留的 Stash。")
    base = parents[2]
    commit = ("-c", "user.name=Git Desk", "-c", "user.email=git-desk@localhost", "-c", "commit.gpgSign=false", "commit-tree")
    index = decoded(git(repo.path, *commit, base + "^{tree}", "-p", base, "-m", "Git Desk restore index"))
    extra = ("-p", parents[3]) if len(parents) == 4 else ()
    work = decoded(git(repo.path, *commit, saved + "^{tree}", "-p", base, "-p", index, *extra, "-m", "Git Desk restore work"))
    print(f"[恢复] {repo.relative}: 上游已包含原暂存内容，从原索引恢复剩余工作改动。")
    git(repo.path, "stash", "apply", work)


def clearable_untracked(repo: Path, head: str, target: str) -> list[tuple[str, bool]]:
    """Untracked local files that only stand in the way of files the fast-forward adds.

    Git refuses a fast-forward when an added path exists untracked, without comparing content. In Cocos projects that is
    the normal case: Creator generates a .meta locally and a teammate commits theirs. Returned are (path, same) for
    untracked regular files of this repository where the target adds a regular file and either the bytes on disk are
    literally the blob (same), or the file is a .meta or equals the blob only after clean filters (kept as a backup).
    Anything else is left for Git to judge exactly as before.
    """
    added = sorted(os.fsdecode(n) for n in split_z(git(repo, "diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", head, target)))
    present = [name for name in added if os.path.lexists(repo / name)]
    if not present:
        return []
    listings: dict[Path, set[str]] = {}

    def listed(folder: Path) -> set[str]:
        if folder not in listings:
            try:
                listings[folder] = set(os.listdir(folder))
            except OSError:
                listings[folder] = set()
        return listings[folder]

    def own_folder(folder: Path) -> bool:
        # Every folder on the way is a real directory of this repository, spelled exactly: not a symlink, not a
        # case-variant, not another repository's checkout.
        if folder == repo:
            return True
        return (own_folder(folder.parent) and folder.is_dir() and not folder.is_symlink()
                and folder.name in listed(folder.parent) and ".git" not in listed(folder))

    result: list[tuple[str, bool]] = []
    for start in range(0, len(present), 100):
        chunk = present[start:start + 100]
        tracked = {os.fsdecode(n) for n in split_z(git(repo, "--literal-pathspecs", "ls-files", "-z", "--", *chunk))}
        incoming = {}
        for row in filter(None, git(repo, "--literal-pathspecs", "--no-replace-objects", "ls-tree", "-r", "-z", "--full-tree", target, "--", *chunk).split(b"\0")):
            meta, name = row.split(b"\t", 1)
            incoming[os.fsdecode(name)] = meta.decode().split(" ")
        candidates = []
        for name in chunk:
            entry, file = incoming.get(name), repo / name
            if (name in tracked or not entry or entry[1] != "blob" or entry[0] not in ("100644", "100755") or "\n" in name
                    or file.is_symlink() or not file.is_file() or not own_folder(file.parent) or file.name not in listed(file.parent)):
                continue
            candidates.append(name)
        if not candidates:
            continue
        try:
            raw = decoded(git(repo, "--literal-pathspecs", "hash-object", "--no-filters", "--", *candidates)).split("\n")
            filtered = decoded(git(repo, "--literal-pathspecs", "hash-object", "--", *candidates)).split("\n")
        except PipelineError:
            continue  # an unreadable file is not clearable; the caller refuses it before anything moves
        if len(raw) != len(candidates) or len(filtered) != len(candidates):
            continue
        for name, plain, clean in zip(candidates, raw, filtered):
            blob = incoming[name][2]
            if plain == blob:
                result.append((name, True))
            elif clean == blob or name.endswith(".meta"):
                result.append((name, False))
    return result


def set_aside(repo: Path, items: list[tuple[str, bool]]) -> tuple[Optional[Path], list[str]]:
    """Moves the files into <git-dir>/git-desk/set-aside/<stamp>/ right before the fast-forward."""
    if not items:
        return None, []
    import datetime
    import uuid
    base = Path(decoded(git(repo, "rev-parse", "--git-path", "git-desk/set-aside")))
    folder = (base if base.is_absolute() else repo / base) / f"{datetime.datetime.now(datetime.timezone.utc):%Y%m%d%H%M%S}-{uuid.uuid4().hex[:6]}"
    moved: list[str] = []
    try:
        for name, _ in items:
            target = folder / name
            target.parent.mkdir(parents=True, exist_ok=True)
            os.rename(repo / name, target)
            moved.append(name)
    except OSError as error:
        left = restore_aside(repo, folder, moved)
        raise PipelineError(
            "没能把占用远端新增路径的本地文件移到备份目录，未更新",
            (f"{len(left)} 个文件没能放回原处，仍在 {folder}：{'、'.join(left[:20])}" if left else "文件已放回原处；") + "检查文件是否被占用后重试。",
            str(error),
        ) from error
    return folder, moved


def restore_aside(repo: Path, folder: Path, moved: list[str]) -> list[str]:
    """Puts set-aside files back when the branch did not move; never overwrites what appeared meanwhile."""
    left: list[str] = []
    for name in moved:
        file = repo / name
        try:
            if os.path.lexists(file):
                left.append(name)
            else:
                file.parent.mkdir(parents=True, exist_ok=True)
                os.rename(folder / name, file)
        except OSError:
            left.append(name)
    if not left:
        import shutil
        shutil.rmtree(folder, ignore_errors=True)
    return left


def settle_aside(repo: Repo, folder: Optional[Path], items: list[tuple[str, bool]]) -> None:
    """After the branch moved: identical copies are redundant; differing ones stay as a reported backup."""
    if not folder or not items:
        return
    kept = [name for name, same in items if not same]
    for name, same in items:
        if same:
            try:
                os.remove(folder / name)
            except OSError:
                pass
    if not kept:
        import shutil
        shutil.rmtree(folder, ignore_errors=True)
    same_count = len(items) - len(kept)
    try:
        if same_count:
            say(f"[让路] {repo.relative}: 远端新增的 {same_count} 个文件在本地已有内容相同的未跟踪副本，已直接采用远端版本。")
        if kept:
            shown = "、".join(kept[:20]) + (f" 等 {len(kept)} 个" if len(kept) > 20 else "")
            say(f"[让路] {repo.relative}: 远端新增的 {len(kept)} 个文件在本地已有字节不同的未跟踪副本（.meta 通常只是 uuid 不同）："
                f"已采用远端提交的版本，本地原文件备份在 {folder}：{shown}")
    except Exception:  # noqa: BLE001 - a console that cannot show a name must not stop the stash restore that follows
        pass


def say(text: str) -> None:
    """print() that survives consoles whose encoding cannot show a file name (GBK pipes on Windows)."""
    try:
        print(text)
    except UnicodeEncodeError:
        encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
        print(text.encode(encoding, "backslashreplace").decode(encoding))


def apply_one(repo: Repo) -> None:
    if decoded(git(repo.path, "rev-parse", "HEAD")) != repo.head:
        raise PipelineError("检查后 HEAD 已变化，更新已停止", "核对当前分支和提交，然后重新运行命令。")
    verify_stage(repo)
    if dirty_paths(repo.path) != repo.dirty:
        raise PipelineError("检查后工作区改动已变化，更新已停止", "核对 git status，然后重新运行命令。")

    saved: Optional[str] = None
    if repo.stash_paths:
        before = ref_sha(repo.path, "refs/stash")
        paths = [os.fsdecode(path) for path in sorted(repo.stash_paths)]
        git(repo.path, "stash", "push", "--include-untracked", "-m",
            f"git pipeline {repo.relative} {repo.head[:12]}", "--", *paths)
        saved = ref_sha(repo.path, "refs/stash")
        if not saved or saved == before:
            raise PipelineError(
                "无法为冲突路径创建临时 stash",
                "检查 git status 和 git stash list，确认本地改动仍在后再重试。",
            )
        print(f"[暂存] {repo.relative}: {saved[:12]}（{len(paths)} 个路径）")

    restore_attempted = False
    try:
        if repo.detached:
            if repo.local_branch:
                git(repo.path, "-c", "submodule.recurse=false", "switch", repo.branch)
            else:
                git(repo.path, "-c", "submodule.recurse=false", "switch", "--create", repo.branch, repo.target)
                git(repo.path, "branch", "--set-upstream-to", repo.remote_ref, repo.branch)
        if repo.action in ("fast-forward", "attach and fast-forward"):
            before = decoded(git(repo.path, "rev-parse", "HEAD"))
            # Judged again right before moving them: only what is still clearable now leaves the worktree.
            current = dict(clearable_untracked(repo.path, before, repo.target))
            cleared = [(name, current[name]) for name, _ in repo.cleared if name in current]
            if len(cleared) != len(repo.cleared):
                raise PipelineError("检查后为远端新增文件让路的本地文件已变化，更新已停止", "核对 git status，然后重新运行命令。")
            folder, moved = set_aside(repo.path, cleared)
            if folder:
                # Said before the merge: an interrupted run still leaves a line telling where the files went.
                say(f"[让路] {repo.relative}: {len(moved)} 个为远端新增文件让路的本地未跟踪文件暂时移到 {folder}")

            def resolve_aside() -> str:
                # Back on the old commit the files return; on the target the copies are settled; anywhere else nothing
                # is deleted and the note says where the files are. A merge can also "succeed" without moving HEAD.
                if not folder:
                    return ""
                try:
                    now = decoded(git(repo.path, "rev-parse", "HEAD"))
                except PipelineError:
                    now = ""
                if now == repo.target:
                    settle_aside(repo, folder, cleared)
                    return ""
                if now == before:
                    left = restore_aside(repo.path, folder, moved)
                    return f" 为远端新增文件让路的 {len(left)} 个本地文件没能放回原处，仍在 {folder}。" if left else ""
                return f" 无法确认分支位置：为远端新增文件让路的 {len(moved)} 个本地文件原样保留在 {folder}。"

            try:
                git(
                    repo.path, "-c", "submodule.recurse=false", "-c", "merge.autostash=false",
                    "merge", "--ff-only", "--no-stat", repo.remote_ref,
                )
            except PipelineError as error:
                note = resolve_aside()
                raise PipelineError(error.reason, error.action + note, error.detail) from error
            except BaseException:
                # Ctrl-C, SIGTERM (SystemExit) or an unexpected error: the files still go back when the branch stayed.
                note = resolve_aside()
                if note:
                    print(f"[让路] {repo.relative}:{note}", file=sys.stderr)
                raise
            note = resolve_aside()
            if note:
                raise PipelineError("快进后分支不在预期提交", "核对当前分支和提交后重新运行。" + note)
        if saved:
            restore_attempted = True
            apply_saved_work(repo, saved)
        if git(repo.path, "ls-files", "--unmerged", "-z"):
            raise PipelineError(
                "恢复临时 stash 后仍有未解决的冲突",
                "运行 git status 查看冲突文件，手动解决并核对暂存区；保留的 stash 标识见下方。",
            )
        verify_stage(repo, rebased=bool(saved))
        if not decoded(git(repo.path, "symbolic-ref", "--quiet", "--short", "HEAD", allowed=(0, 1))):
            raise PipelineError(
                "切换后仓库仍处于游离 HEAD",
                "运行 git status 和 git branch -vv 确认当前提交与目标分支，再手动处理。",
            )
    except PipelineError as error:
        if saved and restore_attempted:
            head = decoded(git(repo.path, "rev-parse", "HEAD"))
            conflicts = sorted(os.fsdecode(n) for n in split_z(git(repo.path, "diff", "--name-only", "--diff-filter=U", "-z")))
            marked = conflict_marked(repo.path, conflicts + sorted(os.fsdecode(n) for n in repo.stash_paths))
            raise StashRestoreError(error, saved, head, conflicts, marked) from error
        if saved:
            # Git retains the stash on conflict. An unsuccessful checkout is restored if possible.
            if not git(repo.path, "ls-files", "--unmerged", "-z"):
                try:
                    git(repo.path, "stash", "apply", "--index", saved)
                except PipelineError:
                    pass
        action = error.action
        if saved:
            action += f" 临时 stash {saved} 已保留；运行 git stash list 核对，确认改动恢复前不要删除。"
        raise PipelineError(error.reason, action, error.detail) from error
    if saved:
        drop_stash(repo, saved)


def apply_updates(repos: list[Repo]) -> int:
    completed = 0
    for repo in repos:
        if repo.skip_reason:
            continue
        try:
            apply_one(repo)
            completed += 1
            print(f"[完成] {repo.relative}: {decoded(git(repo.path, 'rev-parse', '--short', 'HEAD'))}")
        except PipelineError as error:
            repo.skip_reason = str(error)
            print(f"[失败] {repo.relative}\n  {repo.skip_reason}", file=sys.stderr)
    return completed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=os.getcwd(), help="仓库根目录或其中的路径")
    parser.add_argument("--apply", action="store_true", help="执行安全快进并恢复临时暂存的改动")
    parser.add_argument("--branch", action="append", default=[], metavar="PATH=BRANCH", help="为游离 HEAD 的仓库指定目标分支（未指定时依次用 .gitmodules 指定分支、git config gitdesk.preferredBranch（默认 dev）、最新提交所在分支）")
    parser.add_argument("--upstream", action="append", default=[], metavar="PATH=REMOTE:BRANCH", help="上游不明确时指定远端和分支")
    args = parser.parse_args()
    try:
        root = Path(decoded(git(Path(args.repo), "rev-parse", "--show-toplevel"))).resolve()
        repos, missing = discover(root)
        for path, issue in missing:
            print(f"[跳过] {path}\n  {issue}")
        branches = assignments(args.branch, "--branch")
        upstreams = assignments(args.upstream, "--upstream")
        print(f"[检查远端] 并行查询 {len(repos)} 个仓库，{probe_remotes(repos)} 个远端可用；远端未变化的仓库跳过获取", flush=True)
        select_branches(repos, branches, upstreams)
        fetch_targets(repos)
        plan_updates(repos)
        if args.apply:
            prefetch_lfs([repo for repo in repos if not repo.skip_reason and repo.action in ("fast-forward", "attach and fast-forward") and changed_lfs_paths(repo)])
            completed = apply_updates(repos)
            no_remote = sum(repo.skip_no_remote for repo in repos)
            print(f"[汇总] 已完成 {completed}/{len(repos) + len(missing)} 个仓库；无远端分支正常跳过 {no_remote} 个。")
        else:
            print("[汇总] 预览完成；未切换分支或暂存改动。确认计划后加 --apply 执行。")
        unfinished = [repo.relative for repo in repos if repo.skip_reason and not repo.skip_no_remote]
        unfinished.extend(path for path, _ in missing)
        if unfinished:
            print(f"[汇总] 未完成：{', '.join(unfinished)}；处理方法见上方对应仓库。", file=sys.stderr)
        return 2 if unfinished else 0
    except PipelineError as error:
        print(f"[中止]\n  {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
