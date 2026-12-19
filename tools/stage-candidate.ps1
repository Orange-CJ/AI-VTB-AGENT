param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$target = (Resolve-Path -LiteralPath $Destination).Path
# Project code only. Resolve packages from the parent checkout, keep local data out.
& node (Join-Path $PSScriptRoot 'stage-sources.mjs') $target
if ($LASTEXITCODE -ne 0) { throw "Source staging failed: $LASTEXITCODE" }
