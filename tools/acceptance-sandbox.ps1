#requires -Version 7.2
[CmdletBinding(DefaultParameterSetName='Run')]
param(
    [Parameter(Mandatory, ParameterSetName='Run')][scriptblock]$Run,
    [Parameter(ParameterSetName='Run')][switch]$Keep,
    [Parameter(ParameterSetName='Run')][switch]$Hardware,
    [Parameter(ParameterSetName='Run')][ValidateRange(1,65535)][int]$ObsPort,
    [Parameter(Mandatory, ParameterSetName='Inspect')][ValidatePattern('^run-[0-9a-f]{12}$')][string]$Session,
    [Parameter(ParameterSetName='Inspect')][switch]$Apply
)
$ErrorActionPreference = 'Stop'
$creating = $PSCmdlet.ParameterSetName -eq 'Run'
if ($creating) { $Session = 'run-' + [Guid]::NewGuid().ToString('N').Substring(0, 12) }

function Assert-LocalEntry([IO.FileSystemInfo]$Entry) {
    $Entry.Refresh()
    if ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing link or unavailable path: $($Entry.FullName)"
    }
}
function Get-SessionDirectory([string]$Parent, [string]$Name, [switch]$Fresh) {
    $path = Join-Path $Parent $Name
    if ($Fresh -or ($creating -and !(Test-Path -LiteralPath $path))) {
        [void](New-Item -ItemType Directory -Path $path)
    }
    $item = Get-Item -LiteralPath $path -Force
    Assert-LocalEntry $item
    if (!$item.PSIsContainer -or $item.Parent.FullName -ne $Parent -or $item.Name -cne $Name) {
        throw "Invalid session directory: $path"
    }
    return $item.FullName
}
function Measure-SessionScratch([string]$Path, [bool]$Delete) {
    # Validate the complete tree before deleting anything. Never follow a junction.
    foreach ($parent in $artifacts, $base, $homeDir) {
        Assert-LocalEntry (Get-Item -LiteralPath $parent -Force)
    }
    $root = Get-Item -LiteralPath $Path -Force
    Assert-LocalEntry $root
    if (!$root.PSIsContainer -or $root.Name -cne 'scratch' -or $root.Parent.FullName -ne $homeDir) {
        throw "Invalid scratch path: $Path"
    }
    $directories = [Collections.Generic.Queue[IO.DirectoryInfo]]::new()
    $directories.Enqueue($root)
    $items = [Collections.Generic.Stack[IO.FileSystemInfo]]::new()
    $items.Push($root)
    $count = 0
    $bytes = 0L
    while ($directories.Count) {
        $dir = $directories.Dequeue()
        Assert-LocalEntry $dir
        foreach ($entry in $dir.EnumerateFileSystemInfos()) {
            Assert-LocalEntry $entry
            $items.Push($entry)
            if ($entry -is [IO.DirectoryInfo]) { $directories.Enqueue($entry) }
            else { $bytes += $entry.Length; $count++ }
        }
    }
    if ($Delete) {
        # OBS browser helpers may hold a log for a moment after obs64 exits.
        # Retry only Windows sharing/lock violations, never a changed tree.
        $retry = $null
        foreach ($entry in $items) {
            while ($true) {
                Assert-LocalEntry $entry
                try {
                    $entry.Delete()
                    break
                } catch [IO.IOException] {
                    $code = $_.Exception.GetBaseException().HResult -band 0xffff
                    $retry ??= [Diagnostics.Stopwatch]::StartNew()
                    if ($code -notin 32, 33 -or $retry.ElapsedMilliseconds -ge 3000) { throw }
                    Start-Sleep -Milliseconds 100
                }
            }
        }
    }
    [pscustomobject]@{ Session=$Session; Scratch=$Path; Files=$count; Bytes=$bytes; Removed=$Delete; Evidence=$sessionEvidence }
}

$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$artifacts = Get-SessionDirectory $workspace 'artifacts'
$base = Get-SessionDirectory $artifacts 'acceptance'
$homeDir = Get-SessionDirectory $base $Session -Fresh:$creating
$sessionEvidence = Get-SessionDirectory $homeDir 'evidence' -Fresh:$creating
$marker = Join-Path $homeDir '.session'
$identity = [Text.Encoding]::ASCII.GetBytes("live2d-acceptance/1/$Session")
$mode = if ($creating) { [IO.FileMode]::CreateNew } else {
    Assert-LocalEntry (Get-Item -LiteralPath $marker -Force)
    [IO.FileMode]::Open
}
$lease = [IO.File]::Open($marker, $mode, 'ReadWrite', 'None')
try {
    if (!$creating) {
        $actual = [byte[]]::new($identity.Length)
        if ($lease.Length -ne $identity.Length -or $lease.Read($actual, 0, $actual.Length) -ne $actual.Length -or
            [Convert]::ToHexString($actual) -cne [Convert]::ToHexString($identity)) { throw 'Unknown session marker' }
        $scratch = Join-Path $homeDir 'scratch'
        if (Test-Path -LiteralPath $scratch) { Measure-SessionScratch $scratch $Apply.IsPresent }
        else { Write-Host "Already clean: $Session" }
        return
    }
    $lease.Write($identity)
    $lease.Flush()
    $sessionScratch = Get-SessionDirectory $homeDir 'scratch' -Fresh
    $saved = @{}
    $device = $null
    $runFailure = $null
    Write-Host "Session $Session  Evidence $sessionEvidence"
    try {
        if ($Hardware -or $ObsPort) {
            $device = [IO.File]::Open((Join-Path $base '.hardware.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        }
        $temp = Get-SessionDirectory $sessionScratch 'tmp' -Fresh
        $vars = @{ TEMP=$temp; TMP=$temp; CUDA_CACHE_PATH=(Join-Path $sessionScratch 'cuda-cache')
            PYTHONDONTWRITEBYTECODE='1'; LIVE2D_ACCEPTANCE_EVIDENCE=$sessionEvidence
            LIVE2D_ACCEPTANCE_OBS=$(if ($ObsPort) { Join-Path $sessionScratch 'obs' }) }
        if ($ObsPort) {
            # --disable-updater does not disable the plugin/WhatsNew libcurl requests.
            foreach ($key in 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY') { $vars[$key] = 'http://127.0.0.1:1' }
            $vars.NO_PROXY = '127.0.0.1,localhost,::1'
        }
        foreach ($name in $vars.Keys) {
            $saved[$name] = [Environment]::GetEnvironmentVariable($name)
            [Environment]::SetEnvironmentVariable($name, ($vars[$name] ?? [NullString]::Value))
        }
        if ($ObsPort) {
            & node (Join-Path $PSScriptRoot 'stage-obs.mjs') $ObsPort
            if ($LASTEXITCODE -ne 0) { throw 'Could not prepare isolated OBS' }
        }
        & $Run $sessionScratch $sessionEvidence
    } catch {
        $runFailure = $_
        throw
    } finally {
        # PowerShell otherwise converts a missing value to an empty string on .NET 9+.
        foreach ($name in $saved.Keys) {
            [Environment]::SetEnvironmentVariable($name, ($saved[$name] ?? [NullString]::Value))
        }
        if ($device) { $device.Dispose() }
        try {
            Measure-SessionScratch $sessionScratch (!$Keep)
        } catch {
            if ($null -eq $runFailure) { throw }
            Write-Warning "Cleanup also failed for $Session at $sessionScratch. $($_.Exception.Message)" -WarningAction Continue
        }
    }
} finally { $lease.Dispose() }
