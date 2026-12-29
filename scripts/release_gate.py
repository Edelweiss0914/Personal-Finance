#!/usr/bin/env python3
"""release_gate.py — GitHub CI artifact release approval bridge."""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
import urllib.error
import urllib.request
import zipfile
from typing import Any, Callable, Optional

# ---------------------------------------------------------------------------
# Deployment constants (bind locally before use)
# ---------------------------------------------------------------------------
REPOSITORY = 'Edelweiss0914/Personal-Finance'
REPOSITORY_ID = 1497129652
IMAGE_PREFIX = 'ghcr.io/edelweiss0914/personal-finance'
RELEASE_DIR = '/etc/finance-deploy/releases'
AUDIT_DIR = '/var/lib/finance-deploy/approvals'
DEPLOY_RUNNER = '/usr/local/sbin/finance-deploy'

# ---------------------------------------------------------------------------
# Limits
# ---------------------------------------------------------------------------
MAX_INPUT_BYTES = 256 * 1024          # 256 KiB — max stdin / generic input
MAX_ZIP_BYTES = 128 * 1024            # 128 KiB — archive size
MAX_ENTRY_BYTES = 16 * 1024           # 16 KiB  — decompressed ZIP entry
MAX_DECOMPRESS_RATIO = 100            # decompressed / compressed
MAX_HTTP_JSON_BYTES = 1 * 1024 * 1024 # 1 MiB   — HTTP JSON response
MAX_JOBS_PER_PAGE = 100

REQUIRED_JOBS = frozenset([
    "Frontend",
    "Backend PostgreSQL 16",
    "Backend PostgreSQL 17",
    "Release gate tests",
    "Publish images",
])

CI_WORKFLOW_PATH = ".github/workflows/ci.yml"
ARTIFACT_NAME_PREFIX = "release-candidate-"
GH_API_BASE = "https://api.github.com"
USER_AGENT = "release-gate/1.0"
HTTP_TIMEOUT = 30

SHA40_RE = re.compile(r'^[0-9a-f]{40}$')
SHA64_RE = re.compile(r'^[0-9a-f]{64}$')
SCHEMA_RE = re.compile(r'^[a-zA-Z0-9_]{1,64}$')
RELEASE_ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------
class ReleaseGateError(Exception):
    """Base error — message is safe to surface."""


class ValidationError(ReleaseGateError):
    pass


class VerificationError(ReleaseGateError):
    pass


class ApprovalError(ReleaseGateError):
    pass


# ---------------------------------------------------------------------------
# JSON helpers
# ---------------------------------------------------------------------------
def _reject_duplicate_keys(pairs: list) -> dict:
    seen: dict = {}
    for k, v in pairs:
        if k in seen:
            raise ValidationError(f"Duplicate JSON key: {k!r}")
        seen[k] = v
    return seen


def strict_loads(data):
    try:
        if isinstance(data,bytes):
            data=data.decode('utf-8')
        def invalid_constant(value):
            raise ValidationError('Nonstandard JSON constant')
        return json.loads(data,object_pairs_hook=_reject_duplicate_keys,parse_constant=invalid_constant)
    except (UnicodeError,json.JSONDecodeError) as exc:
        raise ValidationError('Invalid UTF-8 JSON') from exc


def strict_loads_bounded(data: bytes, limit: int) -> Any:
    if len(data) > limit:
        raise ValidationError(f"JSON input exceeds {limit} bytes")
    return strict_loads(data)


# ---------------------------------------------------------------------------
# Manifest validation
# ---------------------------------------------------------------------------
def validate_manifest(obj: Any) -> dict:
    """
    Validate and return manifest dict.
    Manifest must be exactly:
      {source_sha, api_image, web_image, expected_schema}
    All strings, strict format.
    """
    if not isinstance(obj, dict):
        raise ValidationError("Manifest must be a JSON object")
    allowed = {"source_sha", "api_image", "web_image", "expected_schema"}
    extra = set(obj) - allowed
    missing = allowed - set(obj)
    if extra:
        raise ValidationError(f"Unexpected manifest keys: {extra}")
    if missing:
        raise ValidationError(f"Missing manifest keys: {missing}")
    for k in allowed:
        if not isinstance(obj[k], str):
            raise ValidationError(f"Manifest field {k!r} must be a string")

    source_sha = obj["source_sha"]
    if not SHA40_RE.fullmatch(source_sha):
        raise ValidationError("source_sha must be 40 lowercase hex chars")

    api_image = obj["api_image"]
    api_prefix = IMAGE_PREFIX + "-api@sha256:"
    if not api_image.startswith(api_prefix):
        raise ValidationError(f"api_image must start with {api_prefix!r}")
    api_digest = api_image[len(api_prefix):]
    if not SHA64_RE.fullmatch(api_digest):
        raise ValidationError("api_image digest must be 64 lowercase hex chars")

    web_image = obj["web_image"]
    web_prefix = IMAGE_PREFIX + "-web@sha256:"
    if not web_image.startswith(web_prefix):
        raise ValidationError(f"web_image must start with {web_prefix!r}")
    web_digest = web_image[len(web_prefix):]
    if not SHA64_RE.fullmatch(web_digest):
        raise ValidationError("web_image digest must be 64 lowercase hex chars")

    if not SCHEMA_RE.fullmatch(obj["expected_schema"]):
        raise ValidationError("expected_schema must be 1-64 alnum/underscore chars")

    return dict(obj)


# ---------------------------------------------------------------------------
# Envelope validation
# ---------------------------------------------------------------------------
def _is_positive_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v > 0


def _bounded_int64(v: Any) -> bool:
    return _is_positive_int(v) and v <= (2**63 - 1)


def validate_envelope(obj: Any) -> dict:
    """
    Validate approval envelope:
      {run_id, run_attempt, artifact_id, expected_sha, archive_base64}
    """
    if not isinstance(obj, dict):
        raise ValidationError("Envelope must be a JSON object")
    allowed = {"run_id", "run_attempt", "artifact_id", "expected_sha", "archive_base64"}
    extra = set(obj) - allowed
    missing = allowed - set(obj)
    if extra:
        raise ValidationError(f"Unexpected envelope keys: {extra}")
    if missing:
        raise ValidationError(f"Missing envelope keys: {missing}")

    for field in ("run_id", "run_attempt", "artifact_id"):
        if not _bounded_int64(obj[field]):
            raise ValidationError(f"{field} must be a positive int64")

    if not isinstance(obj["expected_sha"], str) or not SHA40_RE.fullmatch(obj["expected_sha"]):
        raise ValidationError("expected_sha must be 40 lowercase hex chars")

    if not isinstance(obj["archive_base64"], str) or len(obj["archive_base64"]) > 4 * ((MAX_ZIP_BYTES + 2) // 3):
        raise ValidationError("archive_base64 must be a string")
    try:
        raw = base64.b64decode(obj["archive_base64"], validate=True)
    except Exception:
        raise ValidationError("archive_base64 is not valid base64")
    if not raw or len(raw) > MAX_ZIP_BYTES:
        raise ValidationError(f"Archive exceeds {MAX_ZIP_BYTES} bytes")

    return dict(obj)


# ---------------------------------------------------------------------------
# ZIP / candidate reading
# ---------------------------------------------------------------------------
def read_candidate(archive: bytes) -> dict:
    """
    Extract and validate release-candidate.json from ZIP archive bytes.
    Returns validated manifest dict.
    """
    if len(archive) > MAX_ZIP_BYTES:
        raise ValidationError(f"Archive exceeds {MAX_ZIP_BYTES} bytes")
    try:
        zf = zipfile.ZipFile(io.BytesIO(archive))
    except zipfile.BadZipFile as exc:
        raise ValidationError(f"Invalid ZIP archive: {exc}")

    with zf:
        entries = zf.infolist()
        # Reject directories, paths, symlinks, encryption
        for entry in entries:
            if entry.flag_bits & 0x1:
                raise ValidationError("Encrypted ZIP entries are not allowed")
            name = entry.filename
            if name.endswith('/') or '/' in name or '\\' in name:
                raise ValidationError(f"ZIP entry has path/directory: {name!r}")
            # Detect symlinks via external_attr (Unix mode)
            unix_mode = (entry.external_attr >> 16) & 0xFFFF
            if stat.S_IFMT(unix_mode) not in (0, stat.S_IFREG):
                raise ValidationError(f"ZIP entry is a symlink: {name!r}")

        names = [e.filename for e in entries if not e.filename.endswith('/')]
        if names != ["release-candidate.json"]:
            raise ValidationError(
                f"ZIP must contain exactly one entry 'release-candidate.json', got: {names}"
            )

        entry = zf.getinfo("release-candidate.json")
        if entry.orig_filename != "release-candidate.json" or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise ValidationError("Unsupported ZIP filename or compression")
        if entry.file_size > MAX_ENTRY_BYTES:
            raise ValidationError(f"ZIP entry uncompressed size exceeds {MAX_ENTRY_BYTES} bytes")
        if entry.compress_size > 0:
            ratio = entry.file_size / entry.compress_size
            if ratio > MAX_DECOMPRESS_RATIO:
                raise ValidationError(
                    f"Decompression ratio {ratio:.1f} exceeds limit {MAX_DECOMPRESS_RATIO}"
                )
        try:
            with zf.open(entry) as stream:
                raw = stream.read(MAX_ENTRY_BYTES + 1)
        except zipfile.BadZipFile as exc:
            raise ValidationError(f"ZIP CRC or read error: {exc}")

    if len(raw) > MAX_ENTRY_BYTES:
        raise ValidationError("Decompressed entry exceeds size limit")

    obj = strict_loads_bounded(raw, MAX_ENTRY_BYTES)
    return validate_manifest(obj)


# ---------------------------------------------------------------------------
# HTTP fetch (server-side, no auth)
# ---------------------------------------------------------------------------
def make_fetch_json(base_url=GH_API_BASE):
    if base_url!=GH_API_BASE:
        raise VerificationError('Only the fixed GitHub API host is allowed')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,req,fp,code,msg,headers,newurl):
            return None
    opener=urllib.request.build_opener(NoRedirect())
    def fetch_json(path):
        path=_api_path(path)
        req=urllib.request.Request(GH_API_BASE+'/'+path,headers={'Accept':'application/vnd.github+json','User-Agent':USER_AGENT,'X-GitHub-Api-Version':'2022-11-28'},method='GET')
        try:
            with opener.open(req,timeout=HTTP_TIMEOUT) as resp:
                if resp.status!=200:
                    raise VerificationError('GitHub metadata request did not succeed')
                raw=resp.read(MAX_HTTP_JSON_BYTES+1)
        except (urllib.error.URLError,OSError) as exc:
            raise VerificationError('GitHub metadata request failed; redirects are not permitted') from exc
        return strict_loads_bounded(raw,MAX_HTTP_JSON_BYTES)
    return fetch_json


# ---------------------------------------------------------------------------
# Evidence verification
# ---------------------------------------------------------------------------
def _check_repo_id(run: dict) -> None:
    rid = run.get("repository", {}).get("id")
    hrid = run.get("head_repository", {}).get("id")
    if rid != REPOSITORY_ID:
        raise VerificationError(f"run repository.id {rid} != expected {REPOSITORY_ID}")
    if hrid != REPOSITORY_ID:
        raise VerificationError(f"run head_repository.id {hrid} != expected {REPOSITORY_ID}")


def _check_run_fields(run: dict, expected_sha: str, expected_attempt: int) -> None:
    if run.get("head_branch") != "main":
        raise VerificationError(f"head_branch is {run.get('head_branch')!r}, not 'main'")
    if run.get("head_sha") != expected_sha:
        raise VerificationError(
            f"head_sha {run.get('head_sha')!r} != expected {expected_sha!r}"
        )
    if run.get("status") != "completed":
        raise VerificationError(f"run status is {run.get('status')!r}, not 'completed'")
    if run.get("conclusion") != "success":
        raise VerificationError(f"run conclusion is {run.get('conclusion')!r}, not 'success'")
    if run.get("run_attempt") != expected_attempt:
        raise VerificationError(
            f"run_attempt {run.get('run_attempt')} != expected {expected_attempt}"
        )
    event = run.get("event")
    if event not in ("push", "workflow_dispatch"):
        raise VerificationError(f"run event {event!r} not in (push, workflow_dispatch)")


def _verify_jobs(fetch_json: Callable, run_id: int, attempt: int) -> None:
    path = f"repos/{REPOSITORY}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page={MAX_JOBS_PER_PAGE}"
    data = fetch_json(path)
    total = data.get("total_count")
    jobs = data.get("jobs", [])
    if not isinstance(jobs, list):
        raise VerificationError("jobs is not a list")
    if total != len(jobs):
        raise VerificationError(
            f"total_count {total} != returned job count {len(jobs)}"
        )
    if len(jobs) > MAX_JOBS_PER_PAGE:
        raise VerificationError(f"Job count {len(jobs)} exceeds {MAX_JOBS_PER_PAGE}")

    seen: dict[str, int] = {}
    for job in jobs:
        name = job.get("name")
        if not isinstance(name, str):
            raise VerificationError("Job entry missing string name")
        if name in seen:
            raise VerificationError(f"Duplicate job name: {name!r}")
        seen[name] = 1

    for required in REQUIRED_JOBS:
        if required not in seen:
            raise VerificationError(f"Required job {required!r} not found")
        job_data = next(j for j in jobs if j.get("name") == required)
        if job_data.get("status") != "completed":
            raise VerificationError(f"Required job {required!r} status not completed")
        if job_data.get("conclusion") != "success":
            raise VerificationError(
                f"Required job {required!r} conclusion {job_data.get('conclusion')!r} != success"
            )


def _verify_workflow_path(fetch_json,workflow_id):
    if not _bounded_int64(workflow_id):
        raise VerificationError('Invalid workflow ID')
    data=fetch_json(f'repos/{REPOSITORY}/actions/workflows/{workflow_id}')
    if data.get('id')!=workflow_id or data.get('path')!=CI_WORKFLOW_PATH:
        raise VerificationError('Unexpected workflow identity/path')


def _verify_artifact(
    fetch_json: Callable,
    artifact_id: int,
    run_id: int,
    attempt: int,
    expected_sha: str,
    archive_bytes: bytes,
) -> str:
    """Verify artifact metadata and digest. Returns API digest hex."""
    data = fetch_json(f"repos/{REPOSITORY}/actions/artifacts/{artifact_id}")
    if data.get("id") != artifact_id:
        raise VerificationError(f"Artifact id mismatch: {data.get('id')} != {artifact_id}")

    expected_name = f"{ARTIFACT_NAME_PREFIX}{attempt}"
    if data.get("name") != expected_name:
        raise VerificationError(
            f"Artifact name {data.get('name')!r} != expected {expected_name!r}"
        )
    if data.get("expired") is not False:
        raise VerificationError("Artifact is expired")

    api_digest_full = data.get("digest", "")
    if not isinstance(api_digest_full, str) or not api_digest_full.startswith("sha256:"):
        raise VerificationError("Artifact digest field missing or not sha256:...")
    api_digest_hex = api_digest_full[len("sha256:"):]
    if not SHA64_RE.fullmatch(api_digest_hex):
        raise VerificationError("Artifact digest is not 64 lowercase hex chars")

    wr = data.get("workflow_run", {})
    if wr.get("id") != run_id:
        raise VerificationError(
            f"Artifact workflow_run.id {wr.get('id')} != run_id {run_id}"
        )
    if wr.get("head_sha") != expected_sha:
        raise VerificationError(
            f"Artifact workflow_run.head_sha {wr.get('head_sha')!r} != {expected_sha!r}"
        )
    if wr.get("repository_id") != REPOSITORY_ID:
        raise VerificationError(
            f"Artifact repository_id {wr.get('repository_id')} != {REPOSITORY_ID}"
        )
    if wr.get("head_repository_id") != REPOSITORY_ID:
        raise VerificationError(
            f"Artifact head_repository_id {wr.get('head_repository_id')} != {REPOSITORY_ID}"
        )

    # Hash original archive bytes
    actual_digest = hashlib.sha256(archive_bytes).hexdigest()
    if actual_digest != api_digest_hex:
        raise VerificationError(
            f"Archive SHA256 {actual_digest!r} != API digest {api_digest_hex!r}"
        )

    return api_digest_hex


def verify_evidence(
    envelope: dict,
    fetch_json: Callable,
) -> tuple[dict, dict]:
    """
    Verify the envelope against live GitHub API evidence.
    Returns (evidence_dict, manifest_dict).
    evidence_dict contains verified GitHub IDs, digest, source_sha.
    """
    envelope = validate_envelope(envelope)
    run_id = envelope["run_id"]
    attempt = envelope["run_attempt"]
    artifact_id = envelope["artifact_id"]
    expected_sha = envelope["expected_sha"]

    archive_bytes = base64.b64decode(envelope["archive_base64"])

    # Fetch primary run
    run = fetch_json(f"repos/{REPOSITORY}/actions/runs/{run_id}")
    if run.get("id") != run_id:
        raise VerificationError(f"run id mismatch: {run.get('id')} != {run_id}")
    _check_repo_id(run)
    _check_run_fields(run, expected_sha, attempt)

    workflow_id = run.get("workflow_id")
    if workflow_id is None:
        raise VerificationError("Run missing workflow_id")
    _verify_workflow_path(fetch_json, workflow_id)

    # Verify attempt record
    attempt_run = fetch_json(
        f"repos/{REPOSITORY}/actions/runs/{run_id}/attempts/{attempt}"
    )
    if attempt_run.get("id") != run_id:
        raise VerificationError("Attempt run id mismatch")
    _check_repo_id(attempt_run)
    _check_run_fields(attempt_run, expected_sha, attempt)

    # Verify jobs
    _verify_jobs(fetch_json, run_id, attempt)

    # Verify artifact
    api_digest_hex = _verify_artifact(
        fetch_json, artifact_id, run_id, attempt, expected_sha, archive_bytes
    )

    # Read manifest from archive
    manifest = read_candidate(archive_bytes)

    if manifest["source_sha"] != expected_sha:
        raise VerificationError(
            f"Manifest source_sha {manifest['source_sha']!r} != expected_sha {expected_sha!r}"
        )

    evidence = {
        "run_id": run_id,
        "run_attempt": attempt,
        "artifact_id": artifact_id,
        "expected_sha": expected_sha,
        "api_digest": f"sha256:{api_digest_hex}",
        "source_sha": manifest["source_sha"],
    }
    return evidence, manifest


# ---------------------------------------------------------------------------
# Filesystem security helpers (approve path)
# ---------------------------------------------------------------------------
def _check_fcntl_available() -> None:
    try:
        import fcntl  # noqa: F401
    except ImportError:
        raise ApprovalError("fcntl not available — approve requires Linux")


def _assert_safe_dir(path: str, label: str) -> None:
    """Assert directory is root-owned, mode 0700, no symlinks in ancestors."""
    if not os.path.isabs(path) or '..' in Path(path).parts:
        raise ApprovalError('Approval directory must be absolute without parent traversal')
    # Walk ancestors without resolving symlinks
    parts = []
    p = path
    while True:
        parent = os.path.dirname(p)
        if parent == p:
            break
        parts.append(p)
        p = parent
    parts.append(p)
    parts.reverse()

    for ancestor in parts:
        try:
            st = os.lstat(ancestor)
        except OSError as exc:
            raise ApprovalError(f"Cannot stat {ancestor!r}: {exc}")
        if stat.S_ISLNK(st.st_mode):
            raise ApprovalError(f"Symlink in path: {ancestor!r}")
        if st.st_uid != 0:
            raise ApprovalError(f"{label} ancestor {ancestor!r} not owned by root")
        mode = stat.S_IMODE(st.st_mode)
        if mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise ApprovalError(
                f"{label} ancestor {ancestor!r} is group/other writable"
            )

    # Check target directory itself
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise ApprovalError(f"Cannot stat {label} {path!r}: {exc}")
    if stat.S_ISLNK(st.st_mode):
        raise ApprovalError(f"{label} {path!r} is a symlink")
    if not stat.S_ISDIR(st.st_mode):
        raise ApprovalError(f"{label} {path!r} is not a directory")
    if st.st_uid != 0:
        raise ApprovalError(f"{label} {path!r} not owned by root")
    mode = stat.S_IMODE(st.st_mode)
    if mode != 0o700:
        raise ApprovalError(f"{label} {path!r} mode {oct(mode)} != 0700")


def _safe_open_nofollow(path: str, flags: int, mode: int = 0o600) -> int:
    """Open with O_NOFOLLOW."""
    try:
        o_nofollow = os.O_NOFOLLOW
    except AttributeError:
        raise ApprovalError("O_NOFOLLOW not available on this platform")
    return os.open(path, flags | o_nofollow, mode)


# ---------------------------------------------------------------------------
# Approve
# ---------------------------------------------------------------------------
def _reverify_schema(manifest):
    try:
        result=subprocess.run([DEPLOY_RUNNER,'deployment-info'],capture_output=True,timeout=30,env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':'/root','LANG':'C'})
    except (OSError,subprocess.TimeoutExpired) as exc:
        raise ApprovalError('Installed deployment metadata query failed') from exc
    if result.returncode!=0:
        raise ApprovalError('Installed deployment metadata query failed')
    info=strict_loads_bounded(result.stdout,MAX_INPUT_BYTES)
    if not isinstance(info,dict) or info.get('project')!=REPOSITORY.split('/')[1].lower():
        raise ApprovalError('Deployment project does not match the approved repository')
    if info.get('schema')!=manifest['expected_schema']:
        raise ApprovalError('Live schema differs from release schema; migration is not automatic')
    if not info.get('db_container_id') or info.get('db_container_id')!=info.get('pinned_db_container_id'):
        raise ApprovalError('DB container identity no longer matches the deployment baseline')


def _same_evidence(a: dict, b: dict) -> bool:
    """Check identity fields of evidence match."""
    keys = ("run_id", "run_attempt", "artifact_id", "api_digest", "expected_sha")
    return all(a.get(k) == b.get(k) for k in keys)


def approve_release(release_id,envelope,fetch_json=None):
    _check_fcntl_available()
    import fcntl
    if not hasattr(os,'geteuid') or os.geteuid()!=0:
        raise ApprovalError('approve requires Linux root')
    if not isinstance(release_id,str) or not RELEASE_ID_RE.fullmatch(release_id):
        raise ValidationError('Invalid release ID')
    os.umask(0o077)
    _assert_safe_dir(RELEASE_DIR,'RELEASE_DIR')
    _assert_safe_dir(AUDIT_DIR,'AUDIT_DIR')
    fetch_json=fetch_json or make_fetch_json()
    envelope=validate_envelope(envelope)
    evidence,manifest=verify_evidence(envelope,fetch_json)
    lock_path=os.path.join(AUDIT_DIR,release_id+'.lock')
    lock_fd=_safe_open_nofollow(lock_path,os.O_CREAT|os.O_WRONLY,0o600)
    locked=False
    try:
        _assert_private_file_stat(os.fstat(lock_fd))
        try:
            fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            locked=True
        except OSError as exc:
            raise ApprovalError('Approval is already active for this ID') from exc
        _reverify_schema(manifest)
        current=fetch_json(f'repos/{REPOSITORY}/actions/runs/{envelope["run_id"]}')
        if current.get('id')!=envelope['run_id']:
            raise VerificationError('Run ID changed')
        _check_repo_id(current)
        _check_run_fields(current,envelope['expected_sha'],envelope['run_attempt'])
        audit_path=os.path.join(AUDIT_DIR,release_id+'.json')
        manifest_path=os.path.join(RELEASE_DIR,release_id+'.json')
        audit=None
        if os.path.lexists(audit_path):
            audit=_read_private_json(audit_path)
            if not isinstance(audit,dict) or audit.get('release_id')!=release_id or audit.get('manifest')!=manifest or not isinstance(audit.get('evidence'),dict) or not _same_evidence(audit['evidence'],evidence):
                raise ApprovalError('Existing approval evidence differs; ID is immutable')
        if os.path.lexists(manifest_path):
            existing=validate_manifest(_read_private_json(manifest_path))
            if audit is None or existing!=manifest:
                raise ApprovalError('Existing manifest has no matching approval audit')
            return
        if audit is None:
            audit={'release_id':release_id,'timestamp_utc':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),'evidence':evidence,'manifest':manifest}
            _activate_private_json(audit_path,audit)
        # Existing deployment reader requires the bare four-key manifest.
        _activate_private_json(manifest_path,manifest)
    finally:
        if locked:
            fcntl.flock(lock_fd,fcntl.LOCK_UN)
        os.close(lock_fd)


# ---------------------------------------------------------------------------
# Fetch candidate (local, uses gh CLI)
# ---------------------------------------------------------------------------
def _run_gh_json(args: list[str]) -> Any:
    """Run gh api ... --jq . and return parsed JSON."""
    try:
        result = subprocess.run(
            ["gh", "api"] + args,
            capture_output=True,
            timeout=60,
        )
    except FileNotFoundError:
        raise ReleaseGateError("'gh' CLI not found — authenticate with 'gh auth login'")
    except subprocess.TimeoutExpired:
        raise ReleaseGateError("gh command timed out")
    if result.returncode != 0:
        raise ReleaseGateError("gh command failed (see gh auth status)")
    return strict_loads_bounded(result.stdout, MAX_HTTP_JSON_BYTES)


def make_gh_fetch_json():
    def fetch_json(path):
        return _run_gh_json([_api_path(path)])
    return fetch_json


def fetch_candidate(run_id: int, expected_sha: str, out_path: str) -> None:
    """
    Fetch release candidate artifact from a CI run using local `gh`.
    Writes approval envelope JSON to out_path. Never approves or deploys.
    """
    if not _bounded_int64(run_id):
        raise ValidationError("run_id must be a positive int64")
    if not isinstance(expected_sha,str) or not SHA40_RE.fullmatch(expected_sha):
        raise ValidationError("expected_sha must be 40 lowercase hex chars")

    fetch_json = make_gh_fetch_json()

    # Verify run
    run = fetch_json(f"repos/{REPOSITORY}/actions/runs/{run_id}")
    if run.get("id") != run_id:
        raise VerificationError(f"Run id mismatch: {run.get('id')} != {run_id}")
    _check_repo_id(run)
    attempt = run.get("run_attempt")
    if not _is_positive_int(attempt):
        raise VerificationError("run_attempt missing or invalid")
    _check_run_fields(run, expected_sha, attempt)

    workflow_id = run.get("workflow_id")
    if workflow_id is None:
        raise VerificationError("Run missing workflow_id")
    _verify_workflow_path(fetch_json, workflow_id)

    # Verify attempt
    attempt_run = fetch_json(f"repos/{REPOSITORY}/actions/runs/{run_id}/attempts/{attempt}")
    _check_repo_id(attempt_run)
    _check_run_fields(attempt_run, expected_sha, attempt)

    # Verify jobs
    _verify_jobs(fetch_json, run_id, attempt)

    # List artifacts for this run
    artifacts_data = fetch_json(f"repos/{REPOSITORY}/actions/runs/{run_id}/artifacts?per_page={MAX_JOBS_PER_PAGE}")
    artifacts = artifacts_data.get("artifacts", [])
    if artifacts_data.get("total_count") != len(artifacts) or len(artifacts) > MAX_JOBS_PER_PAGE:
        raise VerificationError("Artifact list is incomplete or too large")
    if not isinstance(artifacts, list):
        raise VerificationError("artifacts is not a list")

    expected_name = f"{ARTIFACT_NAME_PREFIX}{attempt}"
    matching = [
        a for a in artifacts
        if a.get("name") == expected_name and not a.get("expired", True)
    ]
    if len(matching) == 0:
        raise VerificationError(f"No unexpired artifact named {expected_name!r} found")
    if len(matching) > 1:
        raise VerificationError(f"Multiple artifacts named {expected_name!r} found")

    artifact = matching[0]
    artifact_id = artifact.get("id")
    if not _bounded_int64(artifact_id):
        raise VerificationError("Artifact id invalid")

    # Check API size before download
    api_size = artifact.get("size_in_bytes", 0)
    if not _bounded_int64(api_size):
        raise VerificationError("Artifact size_in_bytes invalid")
    if api_size > MAX_ZIP_BYTES:
        raise VerificationError(
            f"Artifact reported size {api_size} exceeds {MAX_ZIP_BYTES}"
        )

    # Download ZIP using gh, write to temp file beside out_path
    out_dir = os.path.dirname(os.path.abspath(out_path))
    zip_tmp_fd, zip_tmp_path = tempfile.mkstemp(dir=out_dir, suffix=".zip.tmp")
    try:
        with os.fdopen(zip_tmp_fd, "wb") as zip_file:
            try:
                dl_result = subprocess.run(
                    [
                        "gh", "api",
                        f"repos/{REPOSITORY}/actions/artifacts/{artifact_id}/zip",
                        "--header", "Accept: application/vnd.github+json",
                    ],
                    stdout=zip_file,
                    stderr=subprocess.DEVNULL,
                    timeout=120,
                )
            except subprocess.TimeoutExpired:
                raise ReleaseGateError("Artifact download timed out")
        if dl_result.returncode != 0:
            raise ReleaseGateError("Artifact download failed")

        # Check actual size after download
        actual_size = os.path.getsize(zip_tmp_path)
        if actual_size > MAX_ZIP_BYTES:
            raise VerificationError(
                f"Downloaded artifact size {actual_size} exceeds {MAX_ZIP_BYTES}"
            )

        with open(zip_tmp_path, "rb") as f:
            archive_bytes = f.read(MAX_ZIP_BYTES + 1)

        if len(archive_bytes) > MAX_ZIP_BYTES:
            raise VerificationError("Archive read back exceeds size limit")

    finally:
        try:
            os.unlink(zip_tmp_path)
        except OSError:
            pass

    # Verify artifact metadata and digest
    api_digest_hex = _verify_artifact(
        fetch_json, artifact_id, run_id, attempt, expected_sha, archive_bytes
    )

    # Read and validate manifest from archive
    manifest = read_candidate(archive_bytes)

    if manifest["source_sha"] != expected_sha:
        raise VerificationError(
            f"Manifest source_sha {manifest['source_sha']!r} != expected_sha {expected_sha!r}"
        )

    # Build envelope
    envelope = {
        "run_id": run_id,
        "run_attempt": attempt,
        "artifact_id": artifact_id,
        "expected_sha": expected_sha,
        "archive_base64": base64.b64encode(archive_bytes).decode("ascii"),
    }

    envelope_json = json.dumps(envelope, indent=2, sort_keys=True).encode("utf-8")

    # Write to temp beside out_path then replace
    out_fd, out_tmp = tempfile.mkstemp(dir=out_dir, suffix=".tmp")
    try:
        try:
            with os.fdopen(out_fd, "wb", closefd=False) as output:
                output.write(envelope_json)
                output.flush()
                os.fsync(output.fileno())
        finally:
            os.close(out_fd)
        os.replace(out_tmp, out_path)
    except Exception:
        try:
            os.unlink(out_tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------------------
# Create candidate (write manifest ZIP)
# ---------------------------------------------------------------------------
def create_candidate(sha,api_digest,web_digest,schema,out_path):
    if not isinstance(api_digest,str) or not re.fullmatch(r'sha256:[0-9a-f]{64}',api_digest) or not isinstance(web_digest,str) or not re.fullmatch(r'sha256:[0-9a-f]{64}',web_digest):
        raise ValidationError('Image digests must be sha256 followed by 64 lowercase hex characters')
    manifest=validate_manifest({'source_sha':sha,'api_image':IMAGE_PREFIX+'-api@'+api_digest,'web_image':IMAGE_PREFIX+'-web@'+web_digest,'expected_schema':schema})
    data=json.dumps(manifest,sort_keys=True,indent=2).encode('utf-8')
    if len(data)>MAX_ENTRY_BYTES:
        raise ValidationError('Candidate is too large')
    parent=os.path.dirname(os.path.abspath(out_path))
    fd,temp=tempfile.mkstemp(dir=parent,prefix='.candidate-')
    try:
        with os.fdopen(fd,'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp,out_path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def _api_path(path):
    if not isinstance(path,str):
        raise VerificationError('Invalid GitHub metadata path')
    normalized=path.lstrip('/')
    if not normalized.startswith('repos/'+REPOSITORY+'/actions/') or '..' in normalized or '://' in normalized or any(ch in normalized for ch in ('\n','\r','#')):
        raise VerificationError('GitHub metadata path is outside the fixed repository')
    return normalized


def _assert_private_file_stat(st):
    if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or stat.S_IMODE(st.st_mode)!=0o600:
        raise ApprovalError('Approval file must be root-owned regular mode 0600')


def _read_private_json(path):
    fd=_safe_open_nofollow(path,os.O_RDONLY)
    try:
        _assert_private_file_stat(os.fstat(fd))
        with os.fdopen(fd,'rb',closefd=False) as stream:
            raw=stream.read(MAX_INPUT_BYTES+1)
        return strict_loads_bounded(raw,MAX_INPUT_BYTES)
    finally:
        os.close(fd)


def _fsync_directory(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _activate_private_json(path,value):
    parent=os.path.dirname(path)
    fd,temp=tempfile.mkstemp(dir=parent,prefix='.approval-')
    try:
        os.fchmod(fd,0o600)
        with os.fdopen(fd,'wb') as stream:
            stream.write(json.dumps(value,sort_keys=True,indent=2).encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())
        # link is atomic and refuses to overwrite an already activated record.
        os.link(temp,path,follow_symlinks=False)
        _fsync_directory(parent)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="release_gate")
    sub = parser.add_subparsers(dest="command")

    p_cand = sub.add_parser("candidate")
    p_cand.add_argument("--sha", required=True)
    p_cand.add_argument("--api-digest", required=True)
    p_cand.add_argument("--web-digest", required=True)
    p_cand.add_argument("--schema", required=True)
    p_cand.add_argument("--out", required=True)

    p_fetch = sub.add_parser("fetch")
    p_fetch.add_argument("--run-id", required=True, type=int)
    p_fetch.add_argument("--expected-sha", required=True)
    p_fetch.add_argument("--out", required=True)

    p_approve = sub.add_parser("approve")
    p_approve.add_argument("id")

    args = parser.parse_args(argv)

    if args.command is None:
        parser.print_help()
        return 2

    try:
        if args.command == "candidate":
            create_candidate(
                sha=args.sha,
                api_digest=args.api_digest,
                web_digest=args.web_digest,
                schema=args.schema,
                out_path=args.out,
            )
            print(f"Candidate manifest written to {args.out}")

        elif args.command == "fetch":
            fetch_candidate(
                run_id=args.run_id,
                expected_sha=args.expected_sha,
                out_path=args.out,
            )
            print(f"Approval envelope written to {args.out}")

        elif args.command == "approve":
            _check_fcntl_available()
            raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
            if len(raw) > MAX_INPUT_BYTES:
                raise ValidationError(f"stdin input exceeds {MAX_INPUT_BYTES} bytes")
            envelope_obj = strict_loads_bounded(raw, MAX_INPUT_BYTES)
            envelope = validate_envelope(envelope_obj)
            approve_release(args.id, envelope)
            print(f"Release {args.id!r} approved successfully")

    except ReleaseGateError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    except Exception:
        print("Error: release processing failed; details suppressed", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())