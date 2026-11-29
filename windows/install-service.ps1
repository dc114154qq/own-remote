<#
.SYNOPSIS
  Opt-in Windows Service installer for UU Remote unattended SAS (Ctrl+Alt+Del) & logon helper.
  Run from an elevated PowerShell prompt on the host machine when unattended logon/UAC elevation support is desired.
#>
param(
  [ValidateSet('install', 'uninstall', 'status')]
  [string]$Action = 'status',
  [string]$BinaryPath = (Join-Path $PSScriptRoot 'build\uu-remote-service.exe')
)

$ErrorActionPreference = 'Stop'
$ServiceName = 'UuRemoteService'

function Require-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '请以管理员身份运行此脚本。'
  }
}

if ($Action -eq 'status') {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($null -eq $svc) {
    Write-Output 'UuRemoteService: not installed'
  } else {
    Write-Output ("UuRemoteService: {0} ({1})" -f $svc.Status, $svc.StartType)
  }
  exit 0
}

Require-Admin

if ($Action -eq 'uninstall') {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($null -ne $svc) {
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
    & sc.exe delete $ServiceName | Out-Null
  }
  Write-Output 'UuRemoteService removed.'
  exit 0
}

if (-not (Test-Path -LiteralPath $BinaryPath)) {
  throw "未找到服务程序：$BinaryPath（请先运行 node build-input.js 构建）。"
}

$resolved = (Resolve-Path -LiteralPath $BinaryPath).Path
# Enable SoftwareSASGeneration policy so SendSAS works on the Winlogon/UAC secure desktop
Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name 'SoftwareSASGeneration' -Type DWord -Value 1

$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($null -ne $existing) {
  if ($existing.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
  & sc.exe delete $ServiceName | Out-Null
  Start-Sleep -Milliseconds 500
}

& sc.exe create $ServiceName binPath= "`"$resolved`"" start= auto DisplayName= "UU Remote Unattended Service" | Out-Null
& sc.exe description $ServiceName "Enables secure Ctrl+Alt+Del (SAS) and unattended logon support for UU Remote." | Out-Null
Start-Service -Name $ServiceName
Write-Output 'UuRemoteService installed and started.'
