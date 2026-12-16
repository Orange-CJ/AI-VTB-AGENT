$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$node = ([string]$env:NODE_EXE).Trim('"')
if (-not $node) { $node = 'node' }
& $node --import tsx server/main.ts @args
exit $LASTEXITCODE
