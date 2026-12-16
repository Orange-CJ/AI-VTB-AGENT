param(
  [switch]$DryRun,
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
if ($DryRun -and $Apply) { throw 'Choose -DryRun or -Apply.' }
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$runtime = Join-Path $root '.cache'
if (-not (Test-Path -LiteralPath $runtime)) { exit 0 }
$runtimeItem = Get-Item -LiteralPath $runtime -Force
if ($runtimeItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '.cache must not be a link.' }
$runtime = $runtimeItem.FullName
$totalBytes = 0L
$targets = [ordered]@{}
# Only regenerable caches. Dated experiments and recordings are retained evidence.
foreach ($name in @('npm-cache', 'pip-cache', 'cosy-pip', 'cosy-pycache', 'qwen-pycache')) {
  $candidate = Join-Path $runtime $name
  if (-not (Test-Path -LiteralPath $candidate)) { continue }
  $target = Get-Item -LiteralPath $candidate -Force
  if ($target.Parent.FullName -ne $runtime -or $target.Name -ne $name -or -not $target.PSIsContainer) {
    throw "Unexpected cache path: $candidate"
  }
  if ($target.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked cache: $candidate" }
  $directories = [Collections.Generic.Stack[string]]::new()
  $directories.Push($target.FullName)
  $bytes = 0L
  while ($directories.Count) {
    foreach ($entry in Get-ChildItem -LiteralPath $directories.Pop() -Force) {
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Cache contains links: $($entry.FullName)"
      }
      if ($entry.PSIsContainer) { $directories.Push($entry.FullName) }
      else { $bytes += $entry.Length }
    }
  }
  $totalBytes += $bytes
  $targets[$target.FullName] = $bytes
}
$mode = if ($Apply) { 'Deleted' } else { 'Preview' }
foreach ($path in $targets.Keys) {
  if ($Apply) { Remove-Item -LiteralPath $path -Recurse -Force }
  Write-Host ("[{0}] {1:N2} MB {2}" -f $mode, ($targets[$path] / 1MB), $path)
}
$hint = if ($Apply) { 'Deleted.' } else { 'Use -Apply to delete.' }
Write-Host ("Caches: {0}, total: {1:N2} MB. {2}" -f $targets.Count, ($totalBytes / 1MB), $hint)
