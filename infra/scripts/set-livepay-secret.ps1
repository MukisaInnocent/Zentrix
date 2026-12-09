# Puts LivePay's keys into production's app secret in AWS Secrets Manager (docs/LIVEPAY.md).
# Run it yourself; it asks for each value without showing it, keeps every other key in the secret, and never shows
# the values (they pass through a temporary file that is deleted straight after). Production runs in the owner's main
# account (886963103011) since 2026-11-30.
#
#   aws login --profile Pexerearn-Main
#   .\infra\scripts\set-livepay-secret.ps1            # asks only for a new API key; keeps the account number and webhook secret
#   .\infra\scripts\set-livepay-secret.ps1 -All       # asks for all three
#
# Then deploy (terraform apply in infra/terraform/new-account/production): the functions read the keys at deploy time.
param([ValidateSet('production')][string]$Environment = 'production', [switch]$All)

$ErrorActionPreference = 'Stop'
$env:AWS_PROFILE = 'Pexerearn-Main'
$secretId = "pexa-$Environment/app"

$account = aws sts get-caller-identity --query Account --output text
if (-not $? -or $account -ne '886963103011') { throw "Signed in to account '$account', not 886963103011. Run: aws login --profile Pexerearn-Main" }

function Read-Hidden([string]$prompt) {
  $secure = Read-Host -Prompt $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
function Has([object]$o, [string]$name) { return ($o.PSObject.Properties.Name -contains $name) -and [bool]$o.$name }

$current = aws secretsmanager get-secret-value --secret-id $secretId --region eu-west-1 --query SecretString --output text
if (-not $?) { throw "Could not read $secretId." }
$app = $current | ConvertFrom-Json

$accountNumber = if (-not $All -and (Has $app 'LIVEPAY_ACCOUNT_NUMBER')) { $app.LIVEPAY_ACCOUNT_NUMBER } else { (Read-Host -Prompt 'LivePay account number (LP...)').Trim() }
if ($accountNumber -notmatch '^[A-Za-z0-9]{4,40}$') { throw 'That does not look like a LivePay account number.' }
$apiKey = Read-Hidden 'Paste the new LivePay API key, then press Enter. It stays hidden'
if (-not $apiKey) { throw 'The API key is needed.' }
$webhook = if (-not $All -and (Has $app 'LIVEPAY_LIVE_WEBHOOK_SECRET')) { $app.LIVEPAY_LIVE_WEBHOOK_SECRET } else { Read-Hidden 'LivePay webhook secret (hidden)' }
if (-not $webhook) { throw 'The webhook secret is needed.' }

foreach ($pair in @(@('LIVEPAY_ACCOUNT_NUMBER', $accountNumber), @('LIVEPAY_LIVE_API_KEY', $apiKey), @('LIVEPAY_LIVE_WEBHOOK_SECRET', $webhook))) {
  $app | Add-Member -NotePropertyName $pair[0] -NotePropertyValue $pair[1] -Force
}

# Through a temporary file (not the command line, which other programs can see), deleted straight after.
$tmp = [IO.Path]::GetTempFileName()
try {
  [IO.File]::WriteAllText($tmp, ($app | ConvertTo-Json -Compress -Depth 10), (New-Object Text.UTF8Encoding $false))
  aws secretsmanager put-secret-value --secret-id $secretId --region eu-west-1 --secret-string "file://$tmp" | Out-Null
  if (-not $?) { throw "Could not update $secretId." }
} finally {
  Remove-Item $tmp -Force
}
Write-Host "LivePay keys saved in $secretId. Keys now in the secret: $(($app.PSObject.Properties.Name) -join ', ')"
Write-Host 'Next: tell Claude "done" (or run terraform apply in infra/terraform/new-account/production).'
