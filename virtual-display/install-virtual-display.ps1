param(
    [ValidateSet('install', 'uninstall', 'status')]
    [string]$Action = 'status',
    [string]$InfPath = (Join-Path $PSScriptRoot 'x64\Release\UuVirtualDisplay\UuVirtualDisplay.inf')
)

$ErrorActionPreference = 'Stop'

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Action -eq 'status') {
    Write-Host "Checking UU Remote Virtual Display driver status..."
    pnputil /enum-drivers | Select-String -Pattern "UuVirtualDisplay|UU Remote Virtual Display" -Context 2,3
    Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like "*UU Remote*" } | Format-Table Status, FriendlyName, InstanceId
    exit 0
}

if (-not (Test-Admin)) {
    throw "Please run this script from an elevated Administrator PowerShell prompt."
}

if ($Action -eq 'install') {
    if (-not (Test-Path $InfPath)) {
        throw "Driver INF not found at $InfPath. Build UuVirtualDisplay.vcxproj (Release|x64) with WDK first."
    }
    Write-Host "Staging driver package: $InfPath"
    pnputil /add-driver $InfPath /install
    Write-Host "Driver installed. If no virtual adapter node exists yet, create root software device UURemoteVirtualDisplay via devcon or SwDeviceCreate."
} elseif ($Action -eq 'uninstall') {
    $devices = Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like "*UU Remote*" }
    foreach ($d in $devices) {
        pnputil /remove-device $d.InstanceId
    }
    Write-Host "Removed UU Remote virtual display devices."
}
