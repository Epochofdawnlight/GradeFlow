# 给 Windows 安装包 / 应用 exe 做 Authenticode 签名（自签名代码签名证书）。
#
# 签名者名称 = GitHub 用户名 Epochofdawnlight（CN=Epochofdawnlight）。
# 说明：
# - 这是自签名证书（不是公共 CA 证书）：本机会把证书加入当前用户的
#   “受信任的根证书颁发机构”和“受信任的发布者”，因此本机验证为 Valid、发布者显示
#   Epochofdawnlight；其他机器需要先导入 release/Epochofdawnlight-code-signing.cer
#   才会信任该签名（否则显示未知发布者/不受信任）。
# - 私钥保存在当前用户证书存储（Cert:\CurrentUser\My），不会写进仓库或安装包。
# - 只对本机当前用户生效，不需要管理员权限。
# - 首次把证书加入“受信任的根证书颁发机构”时，Windows 会弹一次“安全警告”对话框，
#   需要点“是(Y)”确认（脚本会等待该确认；静默/无桌面环境会卡在这里）。
#
# 用法：
#   pwsh -File scripts/sign-windows.ps1 -Files release/win-unpacked/阅流.exe
#   pwsh -File scripts/sign-windows.ps1 -EnsureOnly
param(
  [string]$Subject = 'CN=Epochofdawnlight',
  [string[]]$Files = @(),
  [switch]$EnsureOnly,
  [switch]$RemoveTrust
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $repo 'release'
$cerPath = Join-Path $releaseDir 'Epochofdawnlight-code-signing.cer'
$thumb = $null

function Get-CodeSigningCert {
  Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
    Where-Object { $_.Subject -eq $Subject -and $_.HasPrivateKey } |
    Sort-Object NotAfter -Descending |
    Select-Object -First 1
}

function Ensure-CodeSigningCert {
  $cert = Get-CodeSigningCert
  if (-not $cert) {
    Write-Host "[sign] creating self-signed code-signing cert: $Subject"
    $cert = New-SelfSignedCertificate `
      -Type CodeSigningCert `
      -Subject $Subject `
      -FriendlyName 'Epochofdawnlight (GradeFlow)' `
      -KeyAlgorithm RSA `
      -KeyLength 3072 `
      -HashAlgorithm SHA256 `
      -KeyUsage DigitalSignature `
      -KeyExportPolicy Exportable `
      -CertStoreLocation 'Cert:\CurrentUser\My' `
      -NotAfter (Get-Date).AddYears(3)
  }
  return $cert
}

function Ensure-Trusted([System.Security.Cryptography.X509Certificates.X509Certificate2]$cert) {
  $thumb = $cert.Thumbprint
  New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
  $der = [System.Security.Cryptography.X509Certificates.X509ContentType]::Cert
  $raw = $cert.Export($der)
  if (Test-Path $cerPath) {
    $existing = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($cerPath)
    if ($existing.Thumbprint -eq $thumb) {
      Write-Host "[sign] public cert already exported: $cerPath"
    } else {
      [System.IO.File]::WriteAllBytes($cerPath, $raw)
      Write-Host "[sign] exported public cert: $cerPath"
    }
  } else {
    [System.IO.File]::WriteAllBytes($cerPath, $raw)
    Write-Host "[sign] exported public cert: $cerPath"
  }
  foreach ($store in @('Root', 'TrustedPublisher')) {
    $loc = "Cert:\CurrentUser\$store"
    $already = Get-ChildItem $loc -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumb }
    if ($already) {
      Write-Host "[sign] already trusted in CurrentUser\$store ($thumb)"
      continue
    }
    try {
      Import-Certificate -FilePath $cerPath -CertStoreLocation $loc | Out-Null
      Write-Host "[sign] trusted in CurrentUser\$store ($thumb)"
    } catch {
      Write-Warning "[sign] could not import into CurrentUser\$store : $($_.Exception.Message)"
    }
  }
}

function Remove-Trust {
  $cert = Get-CodeSigningCert
  if (-not $cert) {
    Write-Host '[sign] no code-signing cert found'
    return
  }
  foreach ($store in @('Root', 'TrustedPublisher', 'My')) {
    $loc = "Cert:\CurrentUser\$store"
    $found = Get-ChildItem $loc -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $cert.Thumbprint }
    if ($found) {
      $found | Remove-Item -Force -ErrorAction SilentlyContinue
      Write-Host "[sign] removed $($cert.Thumbprint) from CurrentUser\$store"
    }
  }
}

if ($RemoveTrust) {
  Remove-Trust
  exit 0
}

$cert = Ensure-CodeSigningCert
Write-Host "[sign] cert subject=$($cert.Subject) thumb=$($cert.Thumbprint) notAfter=$($cert.NotAfter.ToString('yyyy-MM-dd'))"
if ($EnsureOnly) {
  Ensure-Trusted $cert
  exit 0
}

Ensure-Trusted $cert

if (-not $Files -or $Files.Count -eq 0) {
  Write-Host '[sign] no files given; cert ensured. Pass -Files <path...> to sign.'
  exit 0
}

$failed = 0
foreach ($file in $Files) {
  $full = if ([System.IO.Path]::IsPathRooted($file)) { $file } else { Join-Path $repo $file }
  if (-not (Test-Path $full)) {
    Write-Warning "[sign] skip missing file: $full"
    continue
  }
  try {
    $sig = Set-AuthenticodeSignature -FilePath $full -Certificate $cert -HashAlgorithm SHA256
    $check = Get-AuthenticodeSignature $full
    Write-Host "[sign] $([System.IO.Path]::GetFileName($full)) -> status=$($check.Status) signer=$($check.SignerCertificate.Subject)"
    if ($check.Status -ne 'Valid') {
      $failed += 1
    }
  } catch {
    $failed += 1
    Write-Warning "[sign] failed: $full : $($_.Exception.Message)"
  }
}
if ($failed -gt 0) {
  exit 1
}
