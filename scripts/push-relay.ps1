# Workaround for a local Git defect: in this working directory `git push`
# aborts with "fatal: not a git repository (or any of the parent directories)"
# while `git status`, `git log` and `git fetch` all work. Pushing from a copy of
# the same .git directory under %TEMP% succeeds, so this script relays through
# that copy and then syncs the remote-tracking ref back.
#
# Usage: powershell -NoProfile -File scripts\push-relay.ps1 [-Remote origin] [-Branch main] [-DryRun]
param(
    [string]$Remote = 'origin',
    [string]$Branch = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot

if (-not $Branch) {
    $Branch = (& git -C $repo rev-parse --abbrev-ref HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Cannot determine the current branch.' }
}

Write-Host "repo  : $repo"
Write-Host "branch: $Branch"
Write-Host "remote: $Remote"

$stage = Join-Path $env:TEMP ('dsh-push-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $stage | Out-Null

$code = 1
try {
    Copy-Item -Recurse -Force (Join-Path $repo '.git') (Join-Path $stage '.git')
    Write-Host "stage : $stage"

    Push-Location $stage
    try {
        $args = @('push', $Remote, $Branch)
        if ($DryRun) { $args = @('push', '--dry-run', $Remote, $Branch) }
        & git @args
        $code = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }

    if ($code -ne 0) { throw "push failed with exit code $code" }

    if (-not $DryRun) {
        & git -C $repo fetch $Remote --prune | Out-Null
        $remoteHead = (& git -C $repo rev-parse "$Remote/$Branch").Trim()
        Write-Host "verified: $Remote/$Branch = $remoteHead"
    }
}
finally {
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
}

exit $code
