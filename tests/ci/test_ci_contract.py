"""CI contract tests; no Docker, network, or production data access."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import tempfile
import textwrap
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('finance_check_junit', ROOT / 'scripts/ci/check_junit.py')
CHECKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECKER)


class JunitChecks(unittest.TestCase):
    def setUp(self):
        target = ROOT / '.ci-work'
        target.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix='junit-contract-', dir=target)
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'report.xml'

    def report(self, body):
        self.path.write_text(body, encoding='utf-8')
        return self.path

    def test_passed_report_is_accepted(self):
        self.assertEqual(CHECKER.validate_report(self.report('<testsuites><testsuite failures="0" skipped="0"><testcase name="a"/><testcase name="b"/></testsuite></testsuites>')), 2)

    def test_empty_report_is_rejected(self):
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.report('<testsuite tests="0"/>'))

    def test_failures_errors_and_skips_are_rejected(self):
        for child in ('failure', 'error', 'skipped'):
            with self.subTest(child=child), self.assertRaises(ValueError):
                CHECKER.validate_report(self.report(f'<testsuite><testcase><{child}/></testcase></testsuite>'))

    def test_nonzero_summary_is_not_hidden_by_passed_cases(self):
        for attr in ('failures', 'errors', 'skipped', 'disabled'):
            with self.subTest(attr=attr), self.assertRaises(ValueError):
                CHECKER.validate_report(self.report(f'<testsuite {attr}="1"><testcase name="passed"/></testsuite>'))

    def test_unexecuted_status_is_rejected(self):
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.report('<testsuite><testcase status="notrun"/></testsuite>'))

    def test_missing_and_malformed_reports_fail(self):
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.path)
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.report('<testsuite>'))

    def test_invalid_summary_count_fails(self):
        for count in ('nope', '-1'):
            with self.subTest(count=count), self.assertRaises(ValueError):
                CHECKER.validate_report(self.report(f'<testsuite skipped="{count}"><testcase/></testsuite>'))

    def test_all_pg_modules_are_required(self):
        cases = ''.join(f'<testcase classname="tests.{name}.TestCase" name="works"/>' for name in CHECKER.REQUIRED_PG_MODULES)
        self.assertEqual(CHECKER.validate_report(self.report(f'<testsuite>{cases}</testsuite>'), require_pg=True), len(CHECKER.REQUIRED_PG_MODULES))
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.report('<testsuite><testcase classname="tests.test_backup_postgresql"/></testsuite>'), require_pg=True)

    def test_pg_file_attribute_and_prefixed_path_are_supported(self):
        cases = ''.join(f'<testcase classname="TestClass" file="backend/tests/{name}.py"/>' for name in CHECKER.REQUIRED_PG_MODULES)
        self.assertEqual(CHECKER.validate_report(self.report(f'<testsuite>{cases}</testsuite>'), require_pg=True), len(CHECKER.REQUIRED_PG_MODULES))

    def test_similar_module_name_cannot_satisfy_pg_requirement(self):
        cases = ''.join(f'<testcase classname="tests.{name}_fake"/>' for name in CHECKER.REQUIRED_PG_MODULES)
        with self.assertRaises(ValueError):
            CHECKER.validate_report(self.report(f'<testsuite>{cases}</testsuite>'), require_pg=True)

    def test_cli_has_failure_exit_for_skipped_tests(self):
        self.report('<testsuite><testcase><skipped/></testcase></testsuite>')
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(CHECKER.main([str(self.path)]), 1)


class WorkflowContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        cls.pg_setup = (ROOT / 'scripts/ci/setup-postgres.sh').read_text(encoding='utf-8')

    def job(self, name):
        match = re.search(r'^  ' + re.escape(name) + r':\n(.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)', self.workflow, re.M | re.S)
        self.assertIsNotNone(match, name)
        return match.group(1)

    def test_actions_are_pinned_and_default_permissions_are_read_only(self):
        references = re.findall(r'uses:\s*(\S+)', self.workflow)
        self.assertTrue(references)
        for reference in references:
            self.assertRegex(reference, r'^actions/[a-z-]+@[0-9a-f]{40}$')
        prefix = self.workflow.split('jobs:', 1)[0]
        self.assertIn('permissions:\n  contents: read', prefix)
        self.assertNotIn('packages: write', prefix)
        self.assertNotIn('pull_request_target', self.workflow)

    def test_publish_requires_all_test_jobs_and_main_repository(self):
        publish = self.job('publish')
        self.assertIn('needs: [frontend, backend, gate-tests]', publish)
        self.assertIn("github.ref == 'refs/heads/main'", publish)
        self.assertIn("github.repository == 'Edelweiss0914/Personal-Finance'", publish)
        self.assertIn("github.event_name == 'push'", publish)
        self.assertIn("github.event_name == 'workflow_dispatch'", publish)
        self.assertIn('packages: write', publish)
        for name in ('frontend', 'backend', 'gate-tests'):
            self.assertNotIn('packages: write', self.job(name))

    def test_backend_matrix_and_directories_cover_real_tests(self):
        backend = self.job('backend')
        self.assertIn("pg: ['16', '17']", backend)
        self.assertIsNone(re.search(r'^    fail-fast:', backend, re.M))
        self.assertIn('working-directory: backend', backend)
        self.assertIn('python -m compileall -q app migrations', backend)
        self.assertIn('python -m pytest -q --junitxml=../test-results/backend-', backend)
        self.assertIn('--require-pg', backend)
        self.assertIn('finance_migration_test', backend)
        self.assertIn('-h /var/lib/pgsql/hermes-finance-test/socket -p 55439 -U postgres -d postgres', backend)

    def test_frontend_uses_lockfile_build_and_junit_gate(self):
        frontend = self.job('frontend')
        self.assertIn("node-version: '22.22.2'", frontend)
        for command in ('npm ci', 'npm run lint', 'npm test', 'npm run build', 'scripts/ci/check_junit.py test-results/frontend.xml'):
            self.assertIn(command, frontend)

    def test_published_digests_labels_and_attempt_artifact_are_bound(self):
        publish = self.job('publish')
        self.assertEqual(publish.count('org.opencontainers.image.revision=$GITHUB_SHA'), 2)
        self.assertEqual(publish.count('org.opencontainers.image.source=https://github.com/Edelweiss0914/Personal-Finance'), 2)
        self.assertIn('containerimage.digest', publish)
        self.assertIn('release-candidate-${{ github.run_attempt }}', publish)
        self.assertIn('path: release-candidate.json', publish)
        self.assertIn('if-no-files-found: error', publish)
        self.assertNotIn('ssh ', publish)
        self.assertNotIn('release_gate.py approve', publish)

    def published_image_check(self):
        publish = self.job('publish')
        step = publish.split('      - name: Verify published images\n', 1)[1].split('      - name: Determine Alembic schema head', 1)[0]
        code = step.split("          python - <<'PY'\n", 1)[1].split('          PY\n', 1)[0]
        return step, textwrap.dedent(code)

    def run_label_check(self, images):
        _, code = self.published_image_check()
        with mock.patch('builtins.open', mock.mock_open(read_data=json.dumps(images))), \
             mock.patch.dict(os.environ, {'EXPECTED_REVISION': 'a' * 40, 'EXPECTED_SOURCE': 'https://github.com/example/repository'}), \
             contextlib.redirect_stdout(io.StringIO()):
            exec(compile(code, '<published-image-label-check>', 'exec'), {})

    def test_candidate_follows_exact_digest_image_checks(self):
        publish = self.job('publish')
        self.assertLess(publish.index('- name: Extract image digests'), publish.index('- name: Verify published images'))
        self.assertLess(publish.index('- name: Verify published images'), publish.index('- name: Run release gate'))
        self.assertLess(publish.index('- name: Run release gate'), publish.index('- name: Upload release candidate'))
        step, _ = self.published_image_check()
        self.assertIn('api@${{ steps.digests.outputs.api_digest }}', step)
        self.assertIn('web@${{ steps.digests.outputs.web_digest }}', step)
        self.assertIn('docker pull "$API_IMAGE"', step)
        self.assertIn('docker pull "$WEB_IMAGE"', step)
        runs = [line.strip() for line in step.splitlines() if line.strip().startswith('docker run ')]
        self.assertEqual(len(runs), 2)
        for run in runs:
            self.assertIn('--rm --network none --entrypoint ', run)
            for denied in ('--privileged', '--mount', ' -v ', ' --env ', ' -e ', '--env-file'):
                self.assertNotIn(denied, run)
        self.assertIn('import app.main', runs[0])
        self.assertTrue(runs[1].endswith('"$WEB_IMAGE" -t'))

    def test_published_image_labels_match_reviewed_source(self):
        labels = {'org.opencontainers.image.revision': 'a' * 40,
                  'org.opencontainers.image.source': 'https://github.com/example/repository'}
        self.run_label_check([{'Config': {'Labels': labels}}, {'Config': {'Labels': labels}}])

    def test_wrong_published_image_label_blocks_candidate(self):
        labels = {'org.opencontainers.image.revision': 'a' * 40,
                  'org.opencontainers.image.source': 'https://github.com/example/repository'}
        for field in labels:
            with self.subTest(field=field), self.assertRaises(SystemExit):
                self.run_label_check([{'Config': {'Labels': labels}}, {'Config': {'Labels': {**labels, field: 'wrong'}}}])

    def test_missing_image_or_labels_blocks_candidate(self):
        for images in ([], [{'Config': {}}], [{'Config': {'Labels': None}}, {'Config': {'Labels': {}}}]):
            with self.subTest(images=images), self.assertRaises(SystemExit):
                self.run_label_check(images)

    def test_postgres_uses_only_isolated_socket_and_owns_cleanup(self):
        for value in ('--network none', '"listen_addresses="', 'unix_socket_directories=${SOCKET_DIR}', 'finance_backup_test', '55439', 'GITHUB_ACTIONS', 'io.personal-finance.ci-run'):
            self.assertIn(value, self.pg_setup)
        self.assertIn('test "$(cat /proc/1/comm)" = postgres', self.pg_setup)
        cleanup = self.job('backend').split('- name: Cleanup CI container', 1)[1]
        self.assertIn('"$owner" == "$GITHUB_RUN_ID"', cleanup)
        self.assertNotIn('prune', cleanup)

    def test_build_contexts_exclude_host_dependencies_and_secrets(self):
        for directory in ('backend', 'frontend'):
            ignored = (ROOT / directory / '.dockerignore').read_text(encoding='utf-8').splitlines()
            self.assertIn('.env', ignored)
            self.assertIn('.env.*', ignored)
        self.assertIn('node_modules', (ROOT / 'frontend/.dockerignore').read_text())
        dockerfile = (ROOT / 'frontend/Dockerfile').read_text()
        self.assertIn('RUN npm ci', dockerfile)
        self.assertNotIn('RUN npm install', dockerfile)


if __name__ == '__main__':
    unittest.main()
