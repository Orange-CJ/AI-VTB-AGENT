param([string]$OutputDirectory, [string]$BuildRoot)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not $BuildRoot) { $BuildRoot = $workspace }
$BuildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildRoot)
$build = Join-Path $BuildRoot 'build/cosy-native'
$source = Join-Path $BuildRoot 'dependencies/cosyvoice-cpp'
$ggml = Join-Path $workspace 'dependencies/cosy-ggml'
. (Join-Path $PSScriptRoot 'msvc-env.ps1')
Import-MsvcEnvironment -RequiredFiles @(
    Join-Path $workspace 'workers/cosy-worker.cpp'
    Join-Path $workspace 'workers/cosy-declick.h'
    Join-Path $source 'vendor/nlohmann/json.hpp'
    Join-Path $source 'include/cosyvoice.h'
    Join-Path $source 'include/cosyvoice-lowlevel.h'
    foreach ($header in 'ggml.h', 'ggml-cpp.h', 'ggml-alloc.h', 'ggml-backend.h', 'gguf.h') {
        Join-Path $ggml "include/$header"
    }
    foreach ($library in 'cosyvoice.lib', 'ggml.lib', 'ggml-base.lib') {
        Join-Path $build "lib/$library"
    }
)
$bin = if ($OutputDirectory) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
} else { Join-Path $build 'bin' }
[void][IO.Directory]::CreateDirectory($bin)
$inputs = @('cosy-worker.cpp','cosy-declick.h') | ForEach-Object {
    (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $workspace "workers/$_")).Hash.ToLowerInvariant()
}
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $digest = $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($inputs -join "`n"))
    $sourceId = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
} finally { $sha.Dispose() }
$defines = @("/DVT_WORKER_SOURCE=$sourceId")
if ((Test-Path -LiteralPath (Join-Path $workspace '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    $revision = git -C $workspace rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $revision -notmatch '^[0-9a-f]{40}$') { throw 'Cannot identify Git baseline' }
    $defines += "/DVT_WORKER_BASE=$revision"
}
Push-Location $build
try {
    & cl.exe /nologo /utf-8 /EHsc /O2 /std:c++20 /MD /DGGML_BACKEND_SHARED /DGGML_SHARED @defines /I"$source/vendor" /I"$source/include" /I"$ggml/include" /Fe:"$bin/cosy-worker.exe" /Fo:"$build/cosy-worker.obj" "$workspace/workers/cosy-worker.cpp" /link lib/cosyvoice.lib lib/ggml.lib lib/ggml-base.lib
    if ($LASTEXITCODE -ne 0) { throw 'Cosy worker build failed' }
    Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bin 'cosy-worker.exe')
} finally { Pop-Location }
