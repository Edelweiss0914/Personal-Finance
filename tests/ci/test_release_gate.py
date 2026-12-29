"""Synthetic release evidence and approval tests; never contact GitHub or a server."""
import base64
from copy import deepcopy
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import types
import unittest
import warnings
import zipfile
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('release_gate_under_test', ROOT / 'scripts' / 'release_gate.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
try:
    import fcntl
except ImportError:
    fcntl = types.SimpleNamespace(LOCK_EX=2, LOCK_NB=4, LOCK_UN=8, flock=lambda *a: None)

SHA = 'a' * 40
RUN = 123
ATTEMPT = 2
ARTIFACT = 456
WORKFLOW = 789
PREFIX = 'repos/' + gate.REPOSITORY + '/'


def manifest():
    return {'source_sha': SHA, 'api_image': gate.IMAGE_PREFIX + '-api@sha256:' + 'b' * 64,
            'web_image': gate.IMAGE_PREFIX + '-web@sha256:' + 'c' * 64, 'expected_schema': '0015'}


def archive_for(value=None, *, name='release-candidate.json', info=None, raw=None):
    content = json.dumps(value or manifest()).encode() if raw is None else raw
    result = io.BytesIO()
    with zipfile.ZipFile(result, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(info or name, content)
    return result.getvalue()


def fixture():
    archive = archive_for()
    envelope = {'run_id': RUN, 'run_attempt': ATTEMPT, 'artifact_id': ARTIFACT,
                'expected_sha': SHA, 'archive_base64': base64.b64encode(archive).decode()}
    run = {'id': RUN, 'workflow_id': WORKFLOW, 'head_branch': 'main', 'head_sha': SHA,
           'status': 'completed', 'conclusion': 'success', 'run_attempt': ATTEMPT,
           'event': 'push', 'repository': {'id': gate.REPOSITORY_ID},
           'head_repository': {'id': gate.REPOSITORY_ID},
           'path': '.github/workflows/ci.yml@main'}
    artifact = {'id': ARTIFACT, 'name': 'release-candidate-2', 'expired': False,
                'size_in_bytes': len(archive), 'digest': 'sha256:' + hashlib.sha256(archive).hexdigest(),
                'workflow_run': {'id': RUN, 'head_sha': SHA, 'head_branch': 'main',
                                 'repository_id': gate.REPOSITORY_ID, 'head_repository_id': gate.REPOSITORY_ID}}
    jobs = [{'id': index+1, 'name': name, 'status': 'completed', 'conclusion': 'success'}
            for index, name in enumerate(sorted(gate.REQUIRED_JOBS))]
    responses = {
        PREFIX + f'actions/runs/{RUN}': run,
        PREFIX + f'actions/workflows/{WORKFLOW}': {'id': WORKFLOW, 'path': gate.CI_WORKFLOW_PATH},
        PREFIX + f'actions/runs/{RUN}/attempts/{ATTEMPT}': deepcopy(run),
        PREFIX + f'actions/runs/{RUN}/attempts/{ATTEMPT}/jobs?per_page=100': {'total_count': len(jobs), 'jobs': jobs},
        PREFIX + f'actions/artifacts/{ARTIFACT}': artifact,
        PREFIX + f'actions/runs/{RUN}/artifacts?per_page=100': {'total_count': 1, 'artifacts': [deepcopy(artifact)]},
    }
    return archive, envelope, responses


class IsolatedTest(unittest.TestCase):
    def setUp(self):
        temporary_root = ROOT / '.ci-work' / 'release-gate-tests'
        temporary_root.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=temporary_root)
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.archive, self.envelope, self.responses = fixture()
        self.requests = []
        self.guard = mock.patch.object(gate.subprocess, 'run', side_effect=AssertionError('Unexpected subprocess'))
        self.guard.start()
        self.addCleanup(self.guard.stop)

    def fetch_json(self, path):
        self.requests.append(path)
        if path not in self.responses:
            raise AssertionError('Unexpected API endpoint: ' + path)
        return deepcopy(self.responses[path])

    def verify(self):
        return gate.verify_evidence(self.envelope, self.fetch_json)


class ContractTests(IsolatedTest):
    def test_valid_manifest_and_envelope(self):
        self.assertEqual(gate.validate_manifest(manifest()), manifest())
        self.assertEqual(gate.validate_envelope(self.envelope), self.envelope)

    def test_manifest_rejects_wrong_types_and_extra_keys(self):
        for field in manifest():
            for value in (None, False, 1, [], {}):
                with self.subTest(field=field, value=value), self.assertRaises(gate.ReleaseGateError):
                    gate.validate_manifest({**manifest(), field: value})
        with self.assertRaises(gate.ReleaseGateError):
            gate.validate_manifest({**manifest(), 'command': 'not-permitted'})

    def test_manifest_formats_reject_tags_wrong_repository_and_newlines(self):
        cases = [('source_sha', SHA+'\n'), ('expected_schema', '0015\n'),
                 ('api_image', manifest()['api_image']+'\n'), ('web_image', manifest()['web_image']+'\n'),
                 ('api_image', gate.IMAGE_PREFIX+'-api:latest'), ('web_image', manifest()['api_image']),
                 ('api_image', 'ghcr.io/unrelated/api@sha256:'+'b'*64)]
        for field, value in cases:
            with self.subTest(field=field, value=value), self.assertRaises(gate.ReleaseGateError):
                gate.validate_manifest({**manifest(), field: value})

    def test_envelope_rejects_invalid_ids_and_extra_fields(self):
        for field in ('run_id', 'run_attempt', 'artifact_id'):
            for value in (0, -1, True, '1', 2**63):
                with self.subTest(field=field, value=value), self.assertRaises(gate.ReleaseGateError):
                    gate.validate_envelope({**self.envelope, field: value})
        for field, value in [('expected_sha', SHA+'\n'), ('archive_base64', '%%%'), ('url', 'https://invalid.example')]:
            with self.subTest(field=field), self.assertRaises(gate.ReleaseGateError):
                gate.validate_envelope({**self.envelope, field: value})

    def test_duplicate_json_keys_rejected_including_candidate(self):
        with self.assertRaises(gate.ReleaseGateError):
            gate.strict_loads('{"run_id":1,"run_id":2}')
        raw = json.dumps(manifest()).replace('"source_sha":', '"source_sha":"' + SHA + '","source_sha":', 1)
        with self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(archive_for(raw=raw.encode()))

    def test_candidate_command_writes_plain_manifest_not_nested_zip(self):
        target = self.directory / 'release-candidate.json'
        gate.create_candidate(SHA, 'sha256:'+'b'*64, 'sha256:'+'c'*64, '0015', str(target))
        self.assertEqual(json.loads(target.read_text(encoding='utf-8')), manifest())


class ArchiveTests(IsolatedTest):
    def test_original_archive_parses(self):
        self.assertEqual(gate.read_candidate(self.archive), manifest())

    def test_wrong_filenames_paths_and_duplicate_entries_rejected(self):
        for name in ('../release-candidate.json', 'sub/release-candidate.json', 'sub\\release-candidate.json', 'other.json'):
            with self.subTest(name=name), self.assertRaises(gate.ReleaseGateError):
                gate.read_candidate(archive_for(name=name))
        data = io.BytesIO()
        with warnings.catch_warnings(), zipfile.ZipFile(data,'w') as archive:
            warnings.simplefilter('ignore', UserWarning)
            for _ in range(2):
                archive.writestr('release-candidate.json', json.dumps(manifest()))
        with self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(data.getvalue())

    def test_symlink_and_encrypted_entries_rejected(self):
        info = zipfile.ZipInfo('release-candidate.json')
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        with self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(archive_for(info=info))
        encrypted = bytearray(self.archive)
        local = encrypted.index(b'PK\x03\x04')
        central = encrypted.index(b'PK\x01\x02')
        encrypted[local+6] |= 1
        encrypted[central+8] |= 1
        with self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(bytes(encrypted))

    def test_archive_and_decompression_bounds(self):
        with self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(b'x' * (gate.MAX_ZIP_BYTES+1))
        with mock.patch.object(gate,'MAX_ENTRY_BYTES',32), self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(self.archive)
        with mock.patch.object(gate,'MAX_DECOMPRESS_RATIO',1), self.assertRaises(gate.ReleaseGateError):
            gate.read_candidate(self.archive)


class EvidenceTests(IsolatedTest):
    def test_complete_successful_same_attempt_evidence(self):
        evidence, candidate = self.verify()
        self.assertEqual(candidate, manifest())
        self.assertEqual(evidence['run_id'], RUN)
        self.assertEqual(evidence['api_digest'], self.responses[PREFIX+f'actions/artifacts/{ARTIFACT}']['digest'])
        self.assertEqual(set(self.requests), set(self.responses)-{PREFIX+f'actions/runs/{RUN}/artifacts?per_page=100'})

    def test_run_sha_branch_event_status_and_repository_must_match(self):
        run_path = PREFIX+f'actions/runs/{RUN}'
        for field,value in [('id',RUN+1),('head_sha','d'*40),('head_branch','feature'),('event','pull_request'),
                            ('status','in_progress'),('conclusion','failure'),('run_attempt',ATTEMPT+1),
                            ('repository',{'id':gate.REPOSITORY_ID+1}),('head_repository',{'id':gate.REPOSITORY_ID+1})]:
            with self.subTest(field=field):
                original = deepcopy(self.responses[run_path])
                self.responses[run_path][field] = value
                try:
                    with self.assertRaises(gate.ReleaseGateError): self.verify()
                finally: self.responses[run_path] = original

    def test_attempt_record_must_match_and_succeed(self):
        path=PREFIX+f'actions/runs/{RUN}/attempts/{ATTEMPT}'
        for field,value in [('id',RUN+1),('head_sha','d'*40),('conclusion','cancelled'),('run_attempt',ATTEMPT-1)]:
            with self.subTest(field=field):
                original=deepcopy(self.responses[path]);self.responses[path][field]=value
                try:
                    with self.assertRaises(gate.ReleaseGateError): self.verify()
                finally:self.responses[path]=original

    def test_workflow_metadata_has_exact_trusted_path(self):
        path=PREFIX+f'actions/workflows/{WORKFLOW}'
        for value in ('.github/workflows/other.yml',gate.CI_WORKFLOW_PATH+'@untrusted'):
            with self.subTest(path=value):
                self.responses[path]['path']=value
                with self.assertRaises(gate.ReleaseGateError):self.verify()

    def test_skipped_missing_duplicate_and_partial_job_sets_rejected(self):
        path=PREFIX+f'actions/runs/{RUN}/attempts/{ATTEMPT}/jobs?per_page=100'
        original=deepcopy(self.responses[path])
        variants=[]
        skipped=deepcopy(original);skipped['jobs'][0]['conclusion']='skipped';variants.append(skipped)
        missing=deepcopy(original);missing['jobs'].pop();missing['total_count']-=1;variants.append(missing)
        duplicate=deepcopy(original);duplicate['jobs'].append(deepcopy(duplicate['jobs'][0]));duplicate['total_count']+=1;variants.append(duplicate)
        partial=deepcopy(original);partial['total_count']+=1;variants.append(partial)
        for variant in variants:
            with self.subTest(variant=variant):
                self.responses[path]=variant
                with self.assertRaises(gate.ReleaseGateError):self.verify()

    def test_artifact_digest_expiry_attempt_and_association_rejected(self):
        path=PREFIX+f'actions/artifacts/{ARTIFACT}'
        original=deepcopy(self.responses[path])
        mutations=[('id',ARTIFACT+1),('name','release-candidate-1'),('expired',True),('digest',None),('digest','sha256:'+'0'*64)]
        for key in ('id','head_sha','repository_id','head_repository_id'):
            wr=deepcopy(original['workflow_run']);wr[key]='d'*40 if key=='head_sha' else 999
            mutations.append(('workflow_run',wr))
        for field,value in mutations:
            with self.subTest(field=field,value=value):
                self.responses[path]=deepcopy(original);self.responses[path][field]=value
                with self.assertRaises(gate.ReleaseGateError):self.verify()

    def test_manifest_sha_must_match_reviewed_commit_even_with_valid_archive_digest(self):
        candidate={**manifest(),'source_sha':'d'*40}
        archive=archive_for(candidate)
        self.envelope['archive_base64']=base64.b64encode(archive).decode()
        self.responses[PREFIX+f'actions/artifacts/{ARTIFACT}']['digest']='sha256:'+hashlib.sha256(archive).hexdigest()
        with self.assertRaises(gate.ReleaseGateError):self.verify()


class ApprovalTests(IsolatedTest):
    @contextlib.contextmanager
    def approval_environment(self, schema_error=False):
        release=self.directory/'releases';audit=self.directory/'approvals'
        release.mkdir(exist_ok=True);audit.mkdir(exist_ok=True)
        schema_failure=gate.ApprovalError('schema mismatch') if schema_error else None
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.dict(sys.modules,{'fcntl':fcntl}))
            stack.enter_context(mock.patch.object(gate.os,'geteuid',return_value=0,create=True))
            stack.enter_context(mock.patch.object(gate,'RELEASE_DIR',str(release)))
            stack.enter_context(mock.patch.object(gate,'AUDIT_DIR',str(audit)))
            stack.enter_context(mock.patch.object(gate,'_assert_safe_dir'))
            # Filesystem mode semantics are tested independently; Windows has no POSIX mode bits.
            stack.enter_context(mock.patch.object(gate,'_assert_private_file_stat'))
            stack.enter_context(mock.patch.object(gate,'_fsync_directory'))
            if not hasattr(os,'fchmod'):
                stack.enter_context(mock.patch.object(gate.os,'fchmod',return_value=None,create=True))
            stack.enter_context(mock.patch.object(gate,'_safe_open_nofollow',side_effect=lambda path,flags,mode=0o600:os.open(path,flags,mode)))
            stack.enter_context(mock.patch.object(gate,'_reverify_schema',side_effect=schema_failure))
            yield release,audit

    def test_approval_writes_four_key_manifest_and_matching_audit_idempotently(self):
        with self.approval_environment() as (release,audit):
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertEqual(json.loads((release/'release-1.json').read_text()),manifest())
            record=json.loads((audit/'release-1.json').read_text())
            self.assertEqual(record['manifest'],manifest())
            before=(release/'release-1.json').read_bytes()
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertEqual((release/'release-1.json').read_bytes(),before)

    def test_changed_existing_audit_cannot_be_ignored(self):
        with self.approval_environment() as (release,audit):
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            audit_path=audit/'release-1.json';record=json.loads(audit_path.read_text())
            record['evidence']['run_id']=RUN+1;audit_path.write_text(json.dumps(record))
            with self.assertRaises(gate.ReleaseGateError):gate.approve_release('release-1',self.envelope,self.fetch_json)

    def test_existing_manifest_without_audit_is_not_overwritten(self):
        with self.approval_environment() as (release,audit):
            target=release/'release-1.json';target.write_text(json.dumps(manifest()))
            before=target.read_bytes()
            with self.assertRaises(gate.ReleaseGateError):gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertEqual(target.read_bytes(),before)

    def test_schema_mismatch_never_activates_manifest(self):
        with self.approval_environment(schema_error=True) as (release,audit):
            with self.assertRaises(gate.ReleaseGateError):gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertFalse((release/'release-1.json').exists())

    def test_audit_published_before_manifest(self):
        with self.approval_environment() as (release,audit):
            activate=gate._activate_private_json;targets=[]
            def observed_activate(path,value):
                targets.append(Path(path));return activate(path,value)
            with mock.patch.object(gate,'_activate_private_json',side_effect=observed_activate):
                gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertLess(targets.index(audit/'release-1.json'),targets.index(release/'release-1.json'))

    def test_invalid_release_id_never_reaches_verification(self):
        with self.approval_environment():
            for value in ('../x','a\n','a b','a;id','A','a'*65):
                with self.subTest(value=value), mock.patch.object(gate,'verify_evidence') as verify:
                    with self.assertRaises(gate.ReleaseGateError):gate.approve_release(value,self.envelope,self.fetch_json)
                    verify.assert_not_called()

    def test_interrupted_matching_audit_can_finish_manifest(self):
        with self.approval_environment() as (release,audit):
            evidence,candidate=self.verify()
            record={'release_id':'release-1','timestamp_utc':'2026-01-01T00:00:00Z','evidence':evidence,'manifest':candidate}
            (audit/'release-1.json').write_text(json.dumps(record))
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertEqual(json.loads((release/'release-1.json').read_text()),manifest())

    def test_different_evidence_cannot_overwrite_existing_release(self):
        with self.approval_environment() as (release,audit):
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            before=(release/'release-1.json').read_bytes()
            changed=deepcopy(self.responses[PREFIX+f'actions/artifacts/{ARTIFACT}'])
            changed['id']=ARTIFACT+1
            self.responses[PREFIX+f'actions/artifacts/{ARTIFACT+1}']=changed
            self.envelope['artifact_id']=ARTIFACT+1
            with self.assertRaises(gate.ReleaseGateError):
                gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertEqual((release/'release-1.json').read_bytes(),before)

    def test_stale_temporary_filename_does_not_block_retry(self):
        with self.approval_environment() as (release,audit):
            stale=audit/'release-1.json.tmp'
            stale.write_bytes(b'previous interrupted temporary file')
            gate.approve_release('release-1',self.envelope,self.fetch_json)
            self.assertTrue((release/'release-1.json').exists())
            self.assertEqual(stale.read_bytes(),b'previous interrupted temporary file')

    def test_schema_query_is_read_only_and_not_deploy(self):
        output=json.dumps({'project':'personal-finance','schema':'0015','db_container_id':'d'*64,'pinned_db_container_id':'d'*64}).encode()
        with mock.patch.object(gate.subprocess,'run',return_value=subprocess.CompletedProcess([],0,output,b'')) as run:
            gate._reverify_schema(manifest())
        self.assertEqual(run.call_args.args[0],[gate.DEPLOY_RUNNER,'deployment-info'])


class PathTrustTests(IsolatedTest):
    def test_private_root_directory_is_accepted(self):
        leaf='/etc/example/releases'
        def inspect(path):
            return types.SimpleNamespace(st_uid=0,st_mode=stat.S_IFDIR|(0o700 if path==leaf else 0o755))
        with mock.patch.object(gate.os,'lstat',side_effect=inspect):
            gate._assert_safe_dir(leaf,'releases')

    def test_symlink_ancestor_writable_parent_and_public_leaf_are_rejected(self):
        leaf='/etc/example/releases'
        for bad_path,mode,uid in [('/etc/example',stat.S_IFLNK|0o777,0),('/etc',stat.S_IFDIR|0o777,0),
                                  (leaf,stat.S_IFDIR|0o755,0),(leaf,stat.S_IFDIR|0o700,1000)]:
            def inspect(path):
                if path==bad_path:return types.SimpleNamespace(st_uid=uid,st_mode=mode)
                return types.SimpleNamespace(st_uid=0,st_mode=stat.S_IFDIR|(0o700 if path==leaf else 0o755))
            with self.subTest(path=bad_path,mode=mode,uid=uid),mock.patch.object(gate.os,'lstat',side_effect=inspect):
                with self.assertRaises(gate.ReleaseGateError):gate._assert_safe_dir(leaf,'releases')


class PrivateFileTests(IsolatedTest):
    def test_private_root_regular_file_is_accepted(self):
        gate._assert_private_file_stat(types.SimpleNamespace(st_uid=0,st_mode=stat.S_IFREG|0o600))

    def test_nonroot_public_symlink_and_directory_files_rejected(self):
        for uid,mode in ((1000,stat.S_IFREG|0o600),(0,stat.S_IFREG|0o644),
                         (0,stat.S_IFLNK|0o600),(0,stat.S_IFDIR|0o600)):
            with self.subTest(uid=uid,mode=mode),self.assertRaises(gate.ReleaseGateError):
                gate._assert_private_file_stat(types.SimpleNamespace(st_uid=uid,st_mode=mode))


class HttpBoundaryTests(IsolatedTest):
    def test_fixed_host_path_and_redirect_handler(self):
        response=mock.MagicMock()
        response.__enter__.return_value=response
        response.status=200
        response.read.return_value=b'{"ok":true}'
        opener=mock.Mock();opener.open.return_value=response
        with mock.patch.object(gate.urllib.request,'build_opener',return_value=opener) as builder:
            fetch=gate.make_fetch_json()
            self.assertEqual(fetch(PREFIX+f'actions/runs/{RUN}'),{'ok':True})
            handler=builder.call_args.args[0]
            request=opener.open.call_args.args[0]
            self.assertEqual(request.full_url,gate.GH_API_BASE+'/'+PREFIX+f'actions/runs/{RUN}')
            self.assertIsNone(handler.redirect_request(request,None,302,'redirect',{},'https://invalid.example/'))
        self.assertEqual(response.read.call_args.args[0],gate.MAX_HTTP_JSON_BYTES+1)

    def test_redirect_errors_and_other_hosts_are_rejected(self):
        opener=mock.Mock()
        opener.open.side_effect=gate.urllib.error.HTTPError(gate.GH_API_BASE,302,'redirect',{},None)
        with mock.patch.object(gate.urllib.request,'build_opener',return_value=opener):
            with self.assertRaises(gate.ReleaseGateError):gate.make_fetch_json()(PREFIX+f'actions/runs/{RUN}')
        with self.assertRaises(gate.ReleaseGateError):gate.make_fetch_json('https://invalid.example')
        for path in ('https://invalid.example', 'repos/other/repo/actions/runs/1',PREFIX+'actions/../runs/1'):
            with self.subTest(path=path),self.assertRaises(gate.ReleaseGateError):gate._api_path(path)

    def test_metadata_response_size_is_bounded(self):
        response=mock.MagicMock();response.__enter__.return_value=response
        response.status=200;response.read.return_value=b'x'*(gate.MAX_HTTP_JSON_BYTES+1)
        opener=mock.Mock();opener.open.return_value=response
        with mock.patch.object(gate.urllib.request,'build_opener',return_value=opener):
            with self.assertRaises(gate.ReleaseGateError):gate.make_fetch_json()(PREFIX+f'actions/runs/{RUN}')

    def test_installed_schema_project_and_db_identity_are_checked(self):
        good={'project':gate.REPOSITORY.split('/')[1].lower(),'schema':'0015','db_container_id':'d'*64,'pinned_db_container_id':'d'*64}
        for field,value in (('project','other'),('schema','0016'),('db_container_id','e'*64),('pinned_db_container_id',None)):
            with self.subTest(field=field),mock.patch.object(gate.subprocess,'run',return_value=subprocess.CompletedProcess([],0,json.dumps({**good,field:value}).encode(),b'')):
                with self.assertRaises(gate.ReleaseGateError):gate._reverify_schema(manifest())


class FetchTests(IsolatedTest):
    def test_fetch_uses_exact_api_paths_and_preserves_original_archive(self):
        def gh_run(argv, **kwargs):
            self.assertEqual(argv[:2],['gh','api'])
            paths=[arg.lstrip('/') for arg in argv[2:] if isinstance(arg,str) and arg.lstrip('/').startswith('repos/')]
            self.assertEqual(len(paths),1)
            path=paths[0]
            if path==PREFIX+f'actions/artifacts/{ARTIFACT}/zip':
                self.assertTrue(hasattr(kwargs.get('stdout'),'write'))
                kwargs['stdout'].write(self.archive)
                return subprocess.CompletedProcess(argv,0,b'',b'')
            self.assertIn(path,self.responses,'No duplicated repo prefix or wrong endpoint permitted')
            return subprocess.CompletedProcess(argv,0,json.dumps(self.responses[path]).encode(),b'')
        target=self.directory/'approval.json'
        with mock.patch.object(gate.subprocess,'run',side_effect=gh_run):
            gate.fetch_candidate(RUN,SHA,str(target))
        envelope=json.loads(target.read_text())
        self.assertEqual(base64.b64decode(envelope['archive_base64']),self.archive)
        self.assertEqual(gate.validate_envelope(envelope),self.envelope)
        self.assertFalse(list(self.directory.glob('*.zip.tmp')))


if __name__=='__main__':
    unittest.main()
