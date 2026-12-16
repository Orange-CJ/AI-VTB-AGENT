[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(Mandatory)][string]$BliveChatRoot,
    [Parameter(Mandatory, ParameterSetName = 'Install')][ValidatePattern('^[1-9]\d{0,14}$')][string]$Room,
    [Parameter(ParameterSetName = 'Install')][ValidateRange(1,65535)][int]$BridgePort = 19451,
    [Parameter(ParameterSetName = 'Install')][string]$Python = '',
    [Parameter(Mandatory, ParameterSetName = 'Update')][switch]$UpdateScript
)

$ErrorActionPreference = 'Stop'
$app = (Resolve-Path -LiteralPath $BliveChatRoot).Path
if (-not (Test-Path -LiteralPath (Join-Path $app 'blivechat.exe') -PathType Leaf)) {
    throw 'BliveChatRoot must contain the local BliveChat executable'
}
$bridge = Join-Path $app 'data/plugins/live2d-input'
$bridgeConfig = Join-Path $bridge 'config.blivechat-bridge.local.json'

if ($UpdateScript) {
    if (-not (Test-Path -LiteralPath $bridge -PathType Container) -or -not (Test-Path -LiteralPath $bridgeConfig -PathType Leaf)) {
        throw "The plugin directory is not installed yet: $bridge"
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../workers/blivechat.py') -Destination $bridge -Force
    Write-Output $bridgeConfig
    return
}

if (-not $Python) {
    $Python = Join-Path $PSScriptRoot '../.venv/Scripts/python.exe'
}
if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) {
    throw "Python executable not found: $Python"
}
$pythonExe = (Resolve-Path -LiteralPath $Python).Path
if (Test-Path -LiteralPath $bridge) { throw "The plugin directory already exists: $bridge" }

$key = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($key) } finally { $rng.Dispose() }
$token = [BitConverter]::ToString($key).Replace('-', '').ToLowerInvariant()
$utf8 = [Text.UTF8Encoding]::new($false)
$pluginConfig = @{ name = 'Live2D local input bridge'; version = '1.0.0'; author = 'Live2D project';
    description = 'Relay authorized-room text, gift and guard frames to the local kernel'; run = 'start.cmd'; enabled = $true }
$escapedPython = $pythonExe.Replace('%', '%%')
$launcher = "@echo off`r`nchcp 65001 >nul`r`nsetlocal DisableDelayedExpansion`r`n`"$escapedPython`" -B -u `"%~dp0blivechat.py`" `"%~dp0config.blivechat-bridge.local.json`"`r`n"

$plugins = Split-Path -Parent $bridge
$staging = Join-Path $plugins ('.live2d-input-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../workers/blivechat.py') -Destination $staging
    $config = Join-Path $staging 'config.blivechat-bridge.local.json'
    [IO.File]::WriteAllText($config, (@{ room = $Room; port = $BridgePort; token = $token } | ConvertTo-Json), $utf8)
    [IO.File]::WriteAllText((Join-Path $staging 'start.cmd'), $launcher, $utf8)
    [IO.File]::WriteAllText((Join-Path $staging 'plugin.json'), ($pluginConfig | ConvertTo-Json), $utf8)
    [IO.Directory]::Move($staging, $bridge)
} finally {
    if (Test-Path -LiteralPath $staging) {
        foreach ($name in 'blivechat.py', 'config.blivechat-bridge.local.json', 'start.cmd', 'plugin.json') {
            [IO.File]::Delete((Join-Path $staging $name))
        }
        [IO.Directory]::Delete($staging)
    }
}
Write-Output $bridgeConfig
