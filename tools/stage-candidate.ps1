param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$target = (Resolve-Path -LiteralPath $Destination).Path
# Project code only. Resolve packages from the parent checkout, keep local data out.
foreach ($directory in 'server', 'contracts', 'desktop', 'workers', 'tools') {
    $folder = (New-Item -ItemType Directory -Path (Join-Path $target $directory)).FullName
    $files = switch ($directory) {
        workers { 'device.py'; 'bili.py'; 'blivechat.py'; 'plugin-job.py' }
        tools { 'accept.mjs'; 'run-acceptance.ts' }
        default { Get-ChildItem -Path (Join-Path $workspace "$directory/*") -Include *.ts,*.mjs -File | ForEach-Object Name }
    }
    foreach ($name in $files) {
        Copy-Item -LiteralPath (Join-Path $workspace "$directory/$name") -Destination $folder
    }
}
foreach ($name in 'package.json', 'tsconfig.json') {
    [IO.File]::Copy((Join-Path $workspace $name), (Join-Path $target $name))
}
