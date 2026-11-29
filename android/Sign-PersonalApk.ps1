[CmdletBinding()]
param(
    [string]$SdkRoot = $env:ANDROID_HOME,
    [string]$JavaRoot = $env:JAVA_HOME,
    [string]$Source = (Join-Path $PSScriptRoot 'app\build\outputs\apk\release\app-release-unsigned.apk'),
    [string]$Output = (Join-Path $PSScriptRoot 'app\build\outputs\apk\release\MyRemote-android-arm64.apk')
)

$ErrorActionPreference = 'Stop'
if (-not $SdkRoot -or -not $JavaRoot) {
    throw 'Specify the Android SDK and JDK with -SdkRoot and -JavaRoot.'
}
$buildTools = Join-Path $SdkRoot 'build-tools\35.0.0'
$keytool = Join-Path $JavaRoot 'bin\keytool.exe'
$apksigner = Join-Path $buildTools 'apksigner.bat'
$zipalign = Join-Path $buildTools 'zipalign.exe'
foreach ($required in @($Source, $keytool, $apksigner, $zipalign)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Missing required file $required"
    }
}

$signingDirectory = Join-Path $env:LOCALAPPDATA 'OwnRemotePublic\build-signing'
New-Item -ItemType Directory -Path $signingDirectory -Force | Out-Null
$identityStore = Join-Path $signingDirectory 'personal-android.p12'
$protectedPassword = Join-Path $signingDirectory 'personal-android.pass.dpapi'
if (!(Test-Path -LiteralPath $identityStore) -and !(Test-Path -LiteralPath $protectedPassword)) {
    $randomBytes = [byte[]]::new(32)
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($randomBytes) } finally { $generator.Dispose() }
    [Convert]::ToBase64String($randomBytes) | ConvertTo-SecureString -AsPlainText -Force |
        ConvertFrom-SecureString | Set-Content -LiteralPath $protectedPassword -NoNewline -Encoding ascii
    [Array]::Clear($randomBytes, 0, $randomBytes.Length)
}
$password = Get-Content -LiteralPath $protectedPassword -Raw | ConvertTo-SecureString
$pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
$aligned = Join-Path ([System.IO.Path]::GetTempPath()) ("own-remote-{0}.apk" -f [Guid]::NewGuid())
$previousJava = $env:JAVA_HOME
try {
    $env:JAVA_HOME = $JavaRoot
    $env:OWN_REMOTE_ANDROID_SIGNING_PASS = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    if (-not (Test-Path -LiteralPath $identityStore)) {
        $keyArguments = @(
            '-genkeypair', '-keystore', $identityStore, '-storetype', 'PKCS12', '-alias', 'own-remote-android'
            '-keyalg', 'EC', '-groupname', 'secp256r1', '-validity', '10000', '-dname', 'CN=Own Remote Android'
            '-storepass:env', 'OWN_REMOTE_ANDROID_SIGNING_PASS'
        )
        & $keytool @keyArguments
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the personal signing key.' }
    }
    & $zipalign -P 16 -f 4 $Source $aligned
    if ($LASTEXITCODE -ne 0) { throw 'APK alignment failed.' }
    $signArguments = @(
        'sign', '--ks', $identityStore, '--ks-key-alias', 'own-remote-android'
        '--ks-pass', 'env:OWN_REMOTE_ANDROID_SIGNING_PASS', '--out', $Output, $aligned
    )
    & $apksigner @signArguments
    if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
    & $apksigner verify --print-certs $Output
    if ($LASTEXITCODE -ne 0) { throw 'APK signature verification failed.' }
    Get-FileHash -LiteralPath $Output -Algorithm SHA256
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    Remove-Item Env:OWN_REMOTE_ANDROID_SIGNING_PASS -ErrorAction SilentlyContinue
    $env:JAVA_HOME = $previousJava
    if (Test-Path -LiteralPath $aligned) { Remove-Item -LiteralPath $aligned }
}
