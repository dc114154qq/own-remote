<#
.SYNOPSIS
  Installs the Own Remote Windows console service for one Windows account.
#>
param(
  [ValidateSet('install', 'uninstall', 'status')]
  [string]$Action = 'status',
  [string]$BinaryPath,
  [string]$OwnerSid,
  [switch]$EnableWindowsSignIn,
  [switch]$EnableBootHosting
)

$ErrorActionPreference = 'Stop'
$ServiceName = 'UuRemoteService'
$Parameters = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName\Parameters"
$PolicyPath = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$PolicyName = 'SoftwareSASGeneration'
$StableDirectory = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Own Remote Service'
$ScPath = Join-Path ([Environment]::SystemDirectory) 'sc.exe'
$ProviderId = '{57B36D73-6C16-4B9D-A532-65C8217FC249}'
$ProviderPath = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Authentication\Credential Providers\$ProviderId"
$ClassPath = "HKLM:\SOFTWARE\Classes\CLSID\$ProviderId"

function Require-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  if (-not [Environment]::Is64BitProcess -or -not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '请以管理员身份启动 64 位 PowerShell。'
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
if ($EnableBootHosting) { $EnableWindowsSignIn = $true }

if ($Action -eq 'uninstall') {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($null -ne $svc) {
    $installation = Get-ItemProperty -LiteralPath $Parameters -ErrorAction SilentlyContinue
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $ServiceName }
    $svc.Dispose()
    & $ScPath delete $ServiceName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '删除辅助服务失败。' }
    if ($installation.WindowsSignIn -eq 1) {
      foreach ($keyPath in @($ProviderPath, $ClassPath)) {
        if (Test-Path -LiteralPath $keyPath) { Remove-Item -LiteralPath $keyPath -Recurse }
      }
    }
    if ($installation.AddedSasPolicy -eq 1 -and
        (Get-ItemProperty -LiteralPath $PolicyPath -Name $PolicyName -ErrorAction SilentlyContinue).$PolicyName -eq 1) {
      Remove-ItemProperty -LiteralPath $PolicyPath -Name $PolicyName
    }
    if ($installation.ManagedBinary -match '^[a-f0-9]{32}\.exe$') {
      $directory = Get-Item -LiteralPath $StableDirectory -Force -ErrorAction SilentlyContinue
      if ($directory -and -not ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $file = Join-Path $StableDirectory $installation.ManagedBinary
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
        if ($installation.WindowsSignIn -eq 1) {
          $providerFile = [IO.Path]::ChangeExtension($file, '.dll')
          if (Test-Path -LiteralPath $providerFile -PathType Leaf) { Remove-Item -LiteralPath $providerFile -ErrorAction SilentlyContinue }
        }
        if ($installation.BootSignIn -eq 1) {
          $bootFile = [IO.Path]::ChangeExtension($file, '.boot.exe')
          if (Test-Path -LiteralPath $bootFile -PathType Leaf) { Remove-Item -LiteralPath $bootFile }
          $profileDirectory = Join-Path $StableDirectory ('boot-' + [IO.Path]::GetFileNameWithoutExtension($file))
          $item = Get-Item -LiteralPath $profileDirectory -Force -ErrorAction SilentlyContinue
          if ($item -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            foreach ($name in @('identity.bin', 'identity.bin.new')) {
              $profileFile = Join-Path $profileDirectory $name
              if (Test-Path -LiteralPath $profileFile -PathType Leaf) { Remove-Item -LiteralPath $profileFile }
            }
          }
        }
      }
    }
  }
  Write-Output 'UuRemoteService removed.'
  exit 0
}

if (-not $BinaryPath) {
  $BinaryPath = Join-Path $PSScriptRoot 'resources\uu-remote-service.exe'
  if (-not (Test-Path -LiteralPath $BinaryPath -PathType Leaf)) {
    $BinaryPath = Join-Path $PSScriptRoot 'build\uu-remote-service.exe'
  }
}
$source = Get-Item -LiteralPath $BinaryPath
if ($source.PSIsContainer) { throw '请选择服务程序文件。' }
$providerSource = $null
$bootSource = $null
if ($EnableBootHosting) {
  $bootSource = Join-Path $source.DirectoryName 'uu-remote-boot.exe'
  if (-not (Test-Path -LiteralPath $bootSource -PathType Leaf)) { throw '找不到 uu-remote-boot.exe。' }
}
if ($EnableWindowsSignIn) {
  $providerSource = Join-Path $source.DirectoryName 'OwnRemoteCredential.dll'
  if (-not (Test-Path -LiteralPath $providerSource -PathType Leaf)) {
    $providerSource = Join-Path $PSScriptRoot 'build\credential-provider\Release\OwnRemoteCredential.dll'
  }
  if (-not (Test-Path -LiteralPath $providerSource -PathType Leaf)) { throw '找不到 OwnRemoteCredential.dll。' }
  if ((Test-Path -LiteralPath $ClassPath) -or (Test-Path -LiteralPath $ProviderPath)) {
    throw '检测到现有 Own Remote Windows 登录组件，请先卸载旧版。'
  }
}
$owner = if ($OwnerSid) { [Security.Principal.SecurityIdentifier]::new($OwnerSid) } else {
  [Security.Principal.WindowsIdentity]::GetCurrent().User
}
if (-not $owner.IsAccountSid()) { throw '请选择运行 Own Remote 的 Windows 账户。' }
$null = $owner.Translate([Security.Principal.NTAccount])

$priorPolicy = (Get-ItemProperty -LiteralPath $PolicyPath -Name $PolicyName -ErrorAction SilentlyContinue).$PolicyName
if ($null -ne $priorPolicy -and $priorPolicy -notin @(1, 3)) {
  throw 'Windows 策略当前禁止服务发送 Ctrl+Alt+Del。'
}

$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($null -ne $existing) {
  throw '请先用 -Action uninstall 移除已有的 Ctrl+Alt+Del 辅助服务，再安装新版。'
}

$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($administrators)
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($system, $administrators)) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
if (Test-Path -LiteralPath $StableDirectory) {
  $item = Get-Item -LiteralPath $StableDirectory -Force
  $currentAcl = Get-Acl -LiteralPath $StableDirectory
  $unexpectedRules = @($currentAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference -notin @($system, $administrators) })
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $currentAcl.GetOwner([Security.Principal.SecurityIdentifier]) -notin @($system, $administrators) -or
      -not $currentAcl.AreAccessRulesProtected -or $unexpectedRules.Count) {
    throw '现有辅助服务目录的权限与安装要求不符。'
  }
} else {
  New-Item -Path $StableDirectory -ItemType Directory | Out-Null
  Set-Acl -LiteralPath $StableDirectory -AclObject $acl
}

$target = Join-Path $StableDirectory (([Guid]::NewGuid().ToString('N')) + '.exe')
$created = $false
$addedPolicy = $false
$providerTarget = [IO.Path]::ChangeExtension($target, '.dll')
$bootTarget = [IO.Path]::ChangeExtension($target, '.boot.exe')
$bootProfileDirectory = Join-Path $StableDirectory ('boot-' + [IO.Path]::GetFileNameWithoutExtension($target))
try {
  Copy-Item -LiteralPath $source.FullName -Destination $target
  New-Service -Name $ServiceName -BinaryPathName ('"' + $target + '"') -StartupType Manual -DisplayName 'Own Remote Ctrl+Alt+Del Helper' | Out-Null
  $created = $true
  New-Item -Path $Parameters -Force | Out-Null
  Set-ItemProperty -LiteralPath $Parameters -Name OwnerSid -Type String -Value $owner.Value
  Set-ItemProperty -LiteralPath $Parameters -Name ManagedBinary -Type String -Value (Split-Path -Leaf $target)
  if ($EnableBootHosting) {
    Copy-Item -LiteralPath $bootSource -Destination $bootTarget
    New-Item -Path $bootProfileDirectory -ItemType Directory | Out-Null
    $dataAcl = Get-Acl -LiteralPath $bootProfileDirectory
    $dataAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $owner, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $bootProfileDirectory -AclObject $dataAcl
    Set-ItemProperty -LiteralPath $Parameters -Name BootBinary -Type String -Value $bootTarget
    Set-ItemProperty -LiteralPath $Parameters -Name BootProfile -Type String -Value (Join-Path $bootProfileDirectory 'identity.bin')
    Set-ItemProperty -LiteralPath $Parameters -Name BootSignIn -Type DWord -Value 1
  }
  if ($EnableWindowsSignIn) {
    Copy-Item -LiteralPath $providerSource -Destination $providerTarget
    New-Item -Path $ClassPath -Value 'Own Remote' | Out-Null
    $inProc = Join-Path $ClassPath 'InprocServer32'
    New-Item -Path $inProc -Value $providerTarget | Out-Null
    Set-ItemProperty -LiteralPath $inProc -Name ThreadingModel -Type String -Value 'Apartment'
    New-Item -Path $ProviderPath -Value 'Own Remote' | Out-Null
    Set-ItemProperty -LiteralPath $Parameters -Name WindowsSignIn -Type DWord -Value 1
  }
  if ($null -eq $priorPolicy) {
    Set-ItemProperty -LiteralPath $PolicyPath -Name $PolicyName -Type DWord -Value 1
    $addedPolicy = $true
    Set-ItemProperty -LiteralPath $Parameters -Name AddedSasPolicy -Type DWord -Value 1
  }
  Start-Service -Name $ServiceName
  Set-Service -Name $ServiceName -StartupType Automatic
} catch {
  if ($created) {
    Stop-Service -Name $ServiceName -ErrorAction SilentlyContinue
    & $ScPath delete $ServiceName | Out-Null
  }
  if ($addedPolicy) { Remove-ItemProperty -LiteralPath $PolicyPath -Name $PolicyName }
  if ($EnableBootHosting -and (Test-Path -LiteralPath $bootTarget -PathType Leaf)) { Remove-Item -LiteralPath $bootTarget -ErrorAction SilentlyContinue }
  if ($EnableWindowsSignIn) {
    foreach ($keyPath in @($ProviderPath, $ClassPath)) {
      if (Test-Path -LiteralPath $keyPath) { Remove-Item -LiteralPath $keyPath -Recurse }
    }
    if (Test-Path -LiteralPath $providerTarget -PathType Leaf) { Remove-Item -LiteralPath $providerTarget -ErrorAction SilentlyContinue }
  }
  if (Test-Path -LiteralPath $target -PathType Leaf) { Remove-Item -LiteralPath $target -ErrorAction SilentlyContinue }
  throw
}
Write-Output 'Own Remote Ctrl+Alt+Del helper installed and started.'
