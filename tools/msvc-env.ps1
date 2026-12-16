function Invoke-MsvcNinjaBuild([scriptblock]$BuildSteps) {
  # CMake detects /showIncludes in the Windows ANSI code page. If cl emits UTF-8
  # instead, Ninja can record zero headers and reuse objects with an obsolete ABI.
  $previous = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(0)
    & $BuildSteps
  } finally {
    [Console]::OutputEncoding = $previous
  }
}

function Get-MsvcEnvironment {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw 'Visual Studio Installer (vswhere.exe) not found. Cannot check MSVC x64 or Windows SDK.'
  }
  $devcmd = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'Common7\Tools\VsDevCmd.bat'
  if ($LASTEXITCODE -ne 0 -or -not $devcmd) {
    throw 'MSVC C++ x64 build tools not found. Cannot check Windows SDK.'
  }
  $compilerEnvironment = & cmd.exe /d /s /c "`"$devcmd`" -no_logo -arch=x64 >nul && set"
  if ($LASTEXITCODE -ne 0) { throw 'MSVC x64 / Windows SDK environment initialization failed' }
  $variables = @{}
  foreach ($entry in $compilerEnvironment) {
    $position = $entry.IndexOf('=')
    if ($position -gt 0) {
      $variables[$entry.Substring(0, $position)] = $entry.Substring($position + 1)
    }
  }
  return $variables
}

function Import-MsvcEnvironment([string[]]$RequiredFiles, [switch]$RequireGit) {
  $missing = @(
    foreach ($file in $RequiredFiles) {
      if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { $file }
    }
    if ($RequireGit -and -not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
      'Git (git.exe in PATH)'
    }
  )
  try {
    $variables = Get-MsvcEnvironment
    # Inspect the paths selected by VsDevCmd, including the selected Windows SDK version.
    foreach ($check in @(
      @{ Name = 'MSVC x64'; Variable = 'PATH'; File = 'cl.exe' },
      @{ Name = 'MSVC x64'; Variable = 'PATH'; File = 'link.exe' },
      @{ Name = 'Windows SDK'; Variable = 'INCLUDE'; File = 'windows.h' },
      @{ Name = 'Windows SDK x64'; Variable = 'LIB'; File = 'kernel32.lib' }
    )) {
      $found = $variables[$check.Variable] -split ';' | Where-Object {
        $_ -and [IO.File]::Exists([IO.Path]::Combine($_.Trim('"'), $check.File))
      } | Select-Object -First 1
      if (-not $found) { $missing += "$($check.Name) ($($check.File) in $($check.Variable))" }
    }
  } catch {
    $missing += $_.Exception.Message
  }
  if ($missing.Count) { throw "Missing or unavailable build prerequisites:`n - $($missing -join "`n - ")" }
  foreach ($entry in $variables.GetEnumerator()) {
    [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
  }
}
