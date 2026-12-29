# CI images and reviewed release approval

[Project contract](../AGENTS.md) · [Development workflow](DEVELOPMENT-WORKFLOW.md) · [Operations runbook](OPERATIONS.md)

This document defines the CI/artifact approval contract. Use the operations runbook for actual deployment and recovery.

`Finance CI` runs on branch pushes, pull requests and manual dispatch. Frontend lint/tests/build, PostgreSQL 16 and 17 integration tests, empty-database migrations, and release-gate tests must succeed before `main` can publish images.

The PostgreSQL matrix is isolated: no TCP network, a fixed test-only Unix socket and dedicated synthetic database. Existing database/socket/port guard checks remain enabled. JUnit validation rejects empty reports, skipped or failed tests, and missing PostgreSQL modules.

## Published outputs

Main-only publication produces two GHCR images, pinned by build-result digest:

- `ghcr.io/edelweiss0914/personal-finance-api@sha256:…`
- `ghcr.io/edelweiss0914/personal-finance-web@sha256:…`

OCI labels record repository source and the full commit SHA. `release-candidate-<run_attempt>` contains exactly one `release-candidate.json` with `source_sha`, `api_image`, `web_image`, and `expected_schema`. Schema comes from the single Alembic head, not a guessed version.

This artifact is a candidate, not an approval. CI does not possess a home-server SSH key and does not deploy on push. Container package visibility is configured once for anonymous pulls; package publication defaults to private until changed by its owner. Build contexts exclude environment files, local caches, tests and backup files.

## Review and approve

From the repository root, review the exact commit and its completed CI run, then replace the quoted placeholders and supply that full SHA explicitly:

```powershell
& .\scripts\Approve-Release.ps1 -RunId 123456789 -ExpectedSha '<reviewed-40-char-sha>' -ReleaseId release-example -SshHost '<configured-deploy-alias>'
```

The script can use the existing `.ci-venv` interpreter, an installed `python`, or `-Python <executable>`. `gh auth login` and the configured SSH alias are prerequisites. `-FetchOnly` verifies and stores the candidate without contacting the server. It writes files under the repository's ignored `.ci-artifacts` directory.

The approved SSH key holder is the review authority. Specifying `ExpectedSha` records the caller's review decision; the server cannot determine whether a human or AI actually reviewed the code.

The client downloads the **original artifact ZIP** via authenticated `gh`. It never reconstructs a ZIP. The server independently checks public GitHub API metadata: repository IDs, workflow path, main branch, allowed event, exact SHA, current attempt, successful required jobs, artifact association, expiry and SHA256 digest. Missing evidence or a digest mismatch is an error. The ZIP may contain only the bounded candidate JSON; duplicate keys, unsafe paths/types and oversized input are rejected.

A successful `approve-release ID` writes root-private audit evidence before activating the original four-key manifest. IDs are immutable; retrying the same evidence is idempotent. The live project, schema and DB baseline must match. Approval and deployment use coordinated locks.

The approval client runs read-only `preflight` after registration. It **does not call `deploy`**. Actual deployment remains a distinct action using the existing restricted runner, which rechecks image revision/source labels and only replaces API/web. Schema-changing releases require a separate migration procedure.

## Server preparation

The existing restricted runner must be upgraded once to support `approve-release ID`. The locally prepared `deployment-setup/Upgrade-FinanceReleaseBridge.ps1` performs that administrator step without changing policy, DB volumes or containers. It is deliberately excluded from the public repository because it contains this installation's access configuration.

The standalone server helper is `scripts/release_gate.py`. It uses the public GitHub API, so no GitHub token is stored on the server. Root owns its files and approval directories; the deployment account cannot edit them. Unexpected redirects, invalid evidence and private GHCR images must be resolved before declaring the connection ready.

## Boundaries and recovery

- Application images and all CI material contain source/synthetic tests, not production data.
- A source label alone is not provenance proof; the checked workflow, run and artifact digest provide the evidence chain.
- Existing approved manifests remain usable after GitHub artifact retention expires, but a new approval requires unexpired live evidence.
- The release gate never executes migrations or deploy commands.
- The existing runner's backup and rollback limits remain: archive listing is not a full restore test, and image rollback does not undo database writes.
