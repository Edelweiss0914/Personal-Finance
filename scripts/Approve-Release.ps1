#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateRange(1,[long]::MaxValue)][long]$RunId,
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$ExpectedSha,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-z0-9][a-z0-9-]{0,63}$')][string]$ReleaseId,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]*$')][string]$SshHost,
    [string]$Python = 'python',
    [switch]$FetchOnly
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($ExpectedSha -match '[\r\n]' -or $ReleaseId -match '[\r\n]') { throw 'Newlines are not valid identifiers.' }
if (-not $FetchOnly -and [string]::IsNullOrWhiteSpace($SshHost)) { throw '-SshHost is required for approval.' }
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$localPython = Join-Path $repoRoot '.ci-venv\Scripts\python.exe'
if ($Python -eq 'python' -and (Test-Path -LiteralPath $localPython -PathType Leaf)) { $Python = $localPython }
$artifactDir = Join-Path $repoRoot '.ci-artifacts'
New-Item -ItemType Directory -Path $artifactDir -Force | Out-Null
$envelope = Join-Path $artifactDir ("approval-$ReleaseId-$RunId.json")
$gate = Join-Path $PSScriptRoot 'release_gate.py'
& $Python $gate fetch --run-id $RunId --expected-sha $ExpectedSha --out $envelope
if ($LASTEXITCODE -ne 0) { throw 'CI evidence verification failed; no approval sent.' }
if ($FetchOnly) { Write-Host "Verified candidate saved: $envelope. No approval or deployment sent."; return }
# The caller explicitly supplies the commit SHA that was reviewed.
$payload = [IO.File]::ReadAllText($envelope, [Text.Encoding]::UTF8)
$payload | & ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SshHost "approve-release $ReleaseId"
if ($LASTEXITCODE -ne 0) { throw 'Server approval failed. No deployment requested.' }
& ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SshHost "preflight $ReleaseId"
if ($LASTEXITCODE -ne 0) { throw 'Manifest was approved but preflight failed. No deployment requested.' }
Write-Host "Approved and preflight verified: $ReleaseId. No deployment requested."
