# Brings this laptop up to date after changes were merged on GitHub (e.g. from your phone).
#   1. Pulls the latest main into this repo folder.
#   2. Refreshes the ApplyFlow copy that Brave loads, from the released zip.
# Then click "reload" on ApplyFlow in brave://extensions. Never remove it there: that loses your tester ID.
#
# Usage (from this folder):  .\update-local.ps1
param(
  [string]$Installed = "C:\Users\Hp\OneDrive\Desktop\ApplyFlow"
)
$ErrorActionPreference = "Stop"
$root = (git rev-parse --show-toplevel).Trim()
Set-Location $root

# 1. Pull main (stops if you have uncommitted work here, so nothing is overwritten)
if (git status --porcelain) { throw "This folder has uncommitted changes. Commit or stash them first." }
git checkout -q main
git pull --ff-only origin main
if ($LASTEXITCODE -ne 0) { throw "git pull failed." }

# 2. Refresh the installed extension from the released zip
$zip = Join-Path $root "backend\public\ApplyFlow-extension.zip"
$info = Get-Content (Join-Path $root "backend\public\extension.json") -Raw | ConvertFrom-Json
$old = $null
$manifest = Join-Path $Installed "manifest.json"
if (Test-Path $manifest) { $old = (Get-Content $manifest -Raw | ConvertFrom-Json).version }

$tmp = Join-Path $env:TEMP ("applyflow-update-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
try {
  Expand-Archive -Path $zip -DestinationPath $tmp
  $src = Join-Path $tmp "ApplyFlow"
  if (Test-Path $Installed) {
    # Keep a copy of the old folder, in case it had local edits
    $backup = Join-Path $root ("_backups\installed-extension-" + (Get-Date -Format "yyyy-MM-dd-HHmmss") + ".zip")
    New-Item -ItemType Directory -Force (Split-Path $backup) | Out-Null
    Compress-Archive -Path (Join-Path $Installed "*") -DestinationPath $backup
  } else {
    New-Item -ItemType Directory -Force $Installed | Out-Null
  }
  # Mirror into the same folder (same path = same extension ID = tester ID kept)
  robocopy $src $Installed /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying the extension failed (robocopy code $LASTEXITCODE)." }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

Write-Host ""
if ($old -and $old -eq $info.version) {
  Write-Host "Repo updated. Extension files refreshed (version $($info.version))."
} else {
  Write-Host "Repo updated. Extension updated: $old -> $($info.version)."
}
Write-Host "Now open brave://extensions and click reload on ApplyFlow."
# robocopy returns 1 for "files copied": finish with success so it is not mistaken for a failure.
exit 0
