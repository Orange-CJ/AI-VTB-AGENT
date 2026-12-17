param(
    [Parameter(Mandatory)][string]$Destination,
    [ValidateNotNullOrEmpty()][string]$CudaArch
)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
# A fresh directory prevents stale DLLs and partially rebuilt candidates.
$target = (New-Item -ItemType Directory -Path $target).FullName
$source = Join-Path $workspace 'dependencies/cosyvoice-cpp'
# The native build applies patches. Never forward them to the shared checkout.
& robocopy $source (Join-Path $target 'dependencies/cosyvoice-cpp') /E /XJ /XD .git /XF .git /R:0 /W:0 /NFL /NDL /NJH /NJS
if ($LASTEXITCODE -ge 8) { throw 'Could not stage cosyvoice-cpp' }
foreach ($component in 'cosy-native', 'cosy-worker', 'loopback') {
    $options = @()
    if ($component -eq 'cosy-native' -and $PSBoundParameters.ContainsKey('CudaArch')) {
        $options = @('-CudaArch', $CudaArch)
    }
    & (Get-Process -Id $PID).Path -NoProfile -File (Join-Path $PSScriptRoot "build-$component.ps1") -BuildRoot $target @options
    if ($LASTEXITCODE -ne 0) { throw "Candidate build failed: $component" }
}
Push-Location $workspace
try {
    & npm.cmd run build --workspace web -- --outDir (Join-Path $target 'web/dist')
    if ($LASTEXITCODE -ne 0) { throw 'Candidate web build failed' }
} finally { Pop-Location }
& (Join-Path $PSScriptRoot 'stage-candidate.ps1') -Destination $target
