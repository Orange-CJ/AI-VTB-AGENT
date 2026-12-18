param([ValidateNotNullOrEmpty()][string]$CudaArch, [string]$BuildRoot)

$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not $BuildRoot) { $BuildRoot = $workspace }
$source = Join-Path $BuildRoot 'dependencies/cosyvoice-cpp'
$ggml = Join-Path $workspace 'dependencies/cosy-ggml'
$cuda = Join-Path $workspace 'dependencies/cuda-12.8'
$patches = @('cosyvoice-stop-sync.patch', 'cosyvoice-sampler.patch', 'cosyvoice-stream-fill.patch') | ForEach-Object {
    Join-Path $workspace "workers/patches/$_"
}
$cmake = Join-Path $workspace '.venv/Lib/site-packages/cmake/data/bin/cmake.exe'
$ninja = Join-Path $workspace '.venv/Scripts/ninja.exe'
. (Join-Path $PSScriptRoot 'msvc-env.ps1')
Import-MsvcEnvironment -RequireGit -RequiredFiles @(
    $cmake
    $ninja
    $patches
    Join-Path $source 'CMakeLists.txt'
    Join-Path $source 'vendor/pcre2/CMakeLists.txt'
    Join-Path $ggml 'CMakeLists.txt'
    Join-Path $cuda 'bin/nvcc.exe'
    Join-Path $cuda 'include/cuda_runtime.h'
    Join-Path $cuda 'lib/x64/cudart.lib'
    Join-Path $cuda 'lib/x64/cublas.lib'
    Join-Path $cuda 'lib/x64/cublasLt.lib'
)

if (-not $PSBoundParameters.ContainsKey('CudaArch')) {
    try {
        $caps = @(& nvidia-smi.exe --query-gpu=compute_cap '--format=csv,noheader,nounits')
        if ($LASTEXITCODE -ne 0) { throw "nvidia-smi exited with code $LASTEXITCODE" }
        $caps = @($caps | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ } | Sort-Object -Unique)
        if ($caps.Count -ne 1 -or $caps[0] -notmatch '^[1-9][0-9]*\.[0-9]$') {
            throw "Expected one distinct GPU compute capability, got [$($caps -join ', ')]"
        }
        $CudaArch = $caps[0].Replace('.', '')
    } catch {
        throw "CUDA detection failed: $_. Specify -CudaArch explicitly (e.g. 86, 89 or 120)."
    }
}
Write-Host "Cosy CUDA architectures: $CudaArch"

function Invoke-GitApply {
    param(
        [string]$WorkDir,
        [string[]]$GitArgs
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'git'
    $quotedArgs = @($GitArgs | ForEach-Object {
        $escaped = $_ -replace '"', '\"'
        '"' + $escaped + '"'
    })
    $psi.Arguments = 'apply ' + ($quotedArgs -join ' ')
    $psi.WorkingDirectory = $WorkDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.EnvironmentVariables['GIT_CEILING_DIRECTORIES'] = (Split-Path -Parent $WorkDir)
    $psi.EnvironmentVariables.Remove('GIT_DIR')
    $psi.EnvironmentVariables.Remove('GIT_WORK_TREE')
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        [void]$proc.Start()
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        return [pscustomobject]@{
            ExitCode = $proc.ExitCode
            Stdout = $stdoutTask.GetAwaiter().GetResult()
            Stderr = $stderrTask.GetAwaiter().GetResult()
        }
    } finally { $proc.Dispose() }
}

$pending = @()
foreach ($patch in $patches) {
    $reverseCheck = Invoke-GitApply -WorkDir $source -GitArgs @('--reverse', '--check', '--ignore-whitespace', $patch)
    if ($reverseCheck.ExitCode -eq 0 -and $reverseCheck.Stderr -notmatch 'Skipped patch') { continue }
    $forwardCheck = Invoke-GitApply -WorkDir $source -GitArgs @('--check', '--ignore-whitespace', $patch)
    if ($forwardCheck.ExitCode -ne 0 -and (Split-Path -Leaf $patch) -eq 'cosyvoice-sampler.patch') {
        # Existing local builds already contain the first anti-repetition change.
        # Check its exact preimage, then verify the result against the clean-install patch below.
        $patch = Join-Path $workspace 'workers/patches/cosyvoice-sampler-upgrade.patch'
        $forwardCheck = Invoke-GitApply -WorkDir $source -GitArgs @('--check', '--ignore-whitespace', $patch)
    }
    if ($forwardCheck.ExitCode -ne 0 -or $forwardCheck.Stderr -match 'Skipped patch') {
        throw "Failed to verify required patch against dependencies/cosyvoice-cpp: $patch`n$($forwardCheck.Stderr)"
    }
    $pending += $patch
}
# Validate all inputs first, then apply the missing patches in one transaction.
if ($pending.Count) {
    $applyResult = Invoke-GitApply -WorkDir $source -GitArgs (@('--ignore-whitespace') + $pending)
    if ($applyResult.ExitCode -ne 0 -or $applyResult.Stderr -match 'Skipped patch') {
        throw "Failed to apply required patches: $pending`n$($applyResult.Stderr)"
    }
    $reverse = $patches.Clone()
    [array]::Reverse($reverse)
    $postCheck = Invoke-GitApply -WorkDir $source -GitArgs (@('--reverse', '--check', '--ignore-whitespace') + $reverse)
    if ($postCheck.ExitCode -ne 0 -or $postCheck.Stderr -match 'Skipped patch') {
        throw "Patch verification failed after apply: $patches`n$($postCheck.Stderr)"
    }
}
Get-FileHash -Algorithm SHA256 -LiteralPath $patches
$env:CUDA_PATH = $cuda
$env:PATH = "$cuda/bin;$env:PATH"
Invoke-MsvcNinjaBuild {
    & $cmake --fresh -G Ninja -S $source -B (Join-Path $BuildRoot 'build/cosy-native') -DCMAKE_MAKE_PROGRAM="$ninja" -DCMAKE_BUILD_TYPE=Release -DGGML_SOURCE_DIR="$ggml" -DGGML_CUDA=ON -DCUDAToolkit_ROOT="$cuda" -DCMAKE_CUDA_COMPILER="$cuda/bin/nvcc.exe" -DCMAKE_CUDA_ARCHITECTURES="$CudaArch" -DGGML_CUDA_FA=ON -DGGML_CUDA_FA_ALL_QUANTS=OFF -DCOSYVOICE_NO_FRONTEND=ON -DCOSYVOICE_NO_ICU=ON -DCOSYVOICE_NO_AUDIO=ON -DCOSYVOICE_CLI_NO_PLAYBACK=ON -DCOSYVOICE_SERVER_NO_WEBUI=ON -DCOSYVOICE_BUILD_TESTS=OFF
    if ($LASTEXITCODE -ne 0) { throw 'Cosy CMake configure failed' }
    & $cmake --build (Join-Path $BuildRoot 'build/cosy-native') --target cosyvoice --parallel 4
    if ($LASTEXITCODE -ne 0) { throw 'Cosy native build failed' }
    $headers = & $ninja -C (Join-Path $BuildRoot 'build/cosy-native') -t deps | Select-String -SimpleMatch 'cosyvoice-model.h'
    if ($LASTEXITCODE -ne 0 -or !$headers) { throw 'Ninja did not track cosyvoice-model.h. Check MSVC /showIncludes encoding.' }
}
Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $BuildRoot 'build/cosy-native/bin/cosyvoice.dll')
