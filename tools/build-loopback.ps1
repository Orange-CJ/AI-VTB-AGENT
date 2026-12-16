param([string]$BuildRoot)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$cmake = Join-Path $workspace '.venv/Lib/site-packages/cmake/data/bin/cmake.exe'
$ninja = Join-Path $workspace '.venv/Scripts/ninja.exe'
. (Join-Path $PSScriptRoot 'msvc-env.ps1')
Import-MsvcEnvironment -RequiredFiles @(
    $cmake
    $ninja
    Join-Path $workspace 'workers/CMakeLists.txt'
    Join-Path $workspace 'workers/process-loopback.cpp'
)
if (-not $BuildRoot) { $BuildRoot = $workspace }
$build = Join-Path $BuildRoot 'build/loopback'
Invoke-MsvcNinjaBuild {
    & $cmake --fresh -S "$workspace/workers" -B $build -G Ninja -DCMAKE_MAKE_PROGRAM="$ninja" -DCMAKE_BUILD_TYPE=Release -DCMAKE_RUNTIME_OUTPUT_DIRECTORY="$BuildRoot/build"
    if ($LASTEXITCODE -ne 0) { throw 'Loopback CMake configure failed' }
    & $cmake --build $build --target process-loopback
    if ($LASTEXITCODE -ne 0) { throw 'Loopback build failed' }
}
Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $BuildRoot 'build/process-loopback.exe')
