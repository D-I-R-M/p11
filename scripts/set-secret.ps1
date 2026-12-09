<#
 Stores the data-provider API key in SSM Parameter Store as a SecureString.
 The key is typed into a hidden prompt, passed to the AWS CLI through a short-lived
 temp file (never on the command line, so it cannot show up in process lists or shell
 history), and the file is deleted immediately. Nothing is written to the repo.

   .\scripts\set-secret.ps1 -Stage prod [-Region ap-south-1] [-Name railradar-api-key]
   (use -Name open-meteo-api-key for the optional commercial Open-Meteo key)
#>
param(
  [string]$Stage = "prod",
  [string]$Region = $env:AWS_REGION,
  [ValidateSet("railradar-api-key", "open-meteo-api-key")][string]$Name = "railradar-api-key"
)
$ErrorActionPreference = "Stop"
if (-not $Region) { $Region = (aws configure get region) }
if (-not $Region) { throw "Set -Region or AWS_REGION" }

$secure = Read-Host -Prompt "Paste the $Name value (input hidden)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  if ([string]::IsNullOrWhiteSpace($plain)) { throw "Empty value; nothing stored." }
  [IO.File]::WriteAllText($tmp, $plain.Trim(), (New-Object Text.UTF8Encoding($false)))
  $uri = "file://" + ($tmp -replace "\\", "/")
  aws ssm put-parameter --region $Region --name "/fogmode/$Stage/$Name" --type SecureString --overwrite --value $uri --description "Fog Mode $Name" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "aws ssm put-parameter failed" }
  Write-Host "Stored /fogmode/$Stage/$Name in $Region (SecureString)."
} finally {
  if (Test-Path $tmp) { Remove-Item $tmp -Force }
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  Remove-Variable plain, secure -ErrorAction SilentlyContinue
}
