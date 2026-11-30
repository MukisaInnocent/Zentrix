# Account move (owner, 2026-11-30; docs/MIGRATION.md): copies the production app secret (CSRF_SECRET,
# DATA_ENCRYPTION_KEY, LivePay keys, RESEND_WEBHOOK_SECRET, ...) from the old account to the new one, value for
# value. No value is printed: only the key names and a SHA-256 of both copies, which must match.
#
#   .\infra\scripts\copy-app-secret.ps1
#
# Needs both profiles signed in: Pexerearn (old, 931115508621) and Pexerearn-Main (new, 886963103011).
$ErrorActionPreference = 'Stop'
$secretId = 'pexa-production/app'
$old = @{ Profile = 'Pexerearn'; Account = '931115508621' }
$new = @{ Profile = 'Pexerearn-Main'; Account = '886963103011' }

function Assert-Account($target) {
  $id = aws sts get-caller-identity --profile $target.Profile --query Account --output text
  if ($LASTEXITCODE -ne 0 -or $id -ne $target.Account) {
    throw "Profile $($target.Profile) is account '$id', expected $($target.Account). Nothing was copied."
  }
}

function Get-Sha256([string]$text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($text)) | ForEach-Object { $_.ToString('x2') }) -join ''
}

Assert-Account $old
Assert-Account $new

$value = aws secretsmanager get-secret-value --profile $old.Profile --region eu-west-1 --secret-id $secretId --query SecretString --output text
if ($LASTEXITCODE -ne 0 -or -not $value) { throw 'Could not read the old secret. Nothing was copied.' }
$keys = ($value | ConvertFrom-Json).PSObject.Properties.Name
foreach ($required in 'CSRF_SECRET', 'DATA_ENCRYPTION_KEY', 'LIVEPAY_LIVE_API_KEY', 'LIVEPAY_ACCOUNT_NUMBER') {
  if ($keys -notcontains $required) { throw "The old secret has no $required. Nothing was copied." }
}

# Written to a private temporary file (not the command line, which other programs can see), removed at once.
$tmp = Join-Path $env:TEMP ("pexa-secret-" + [guid]::NewGuid().ToString('N') + '.json')
try {
  [System.IO.File]::WriteAllText($tmp, $value, (New-Object System.Text.UTF8Encoding $false))
  aws secretsmanager put-secret-value --profile $new.Profile --region eu-west-1 --secret-id $secretId --secret-string "file://$tmp" --query VersionId --output text | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not write the new secret.' }
} finally {
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
}

$copied = aws secretsmanager get-secret-value --profile $new.Profile --region eu-west-1 --secret-id $secretId --query SecretString --output text
$a = Get-Sha256 $value
$b = Get-Sha256 $copied
"Keys copied: $($keys -join ', ')"
"Old SHA-256: $a"
"New SHA-256: $b"
if ($a -ne $b) { throw 'The two copies differ. Do not continue.' }
'The secret was copied exactly.'
