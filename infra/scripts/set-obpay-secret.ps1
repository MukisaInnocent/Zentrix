# Adds ObPay's keys to production's app secret in AWS Secrets Manager (docs/OBPAY.md).
# Run it yourself; it asks for each value without showing it, keeps every other key in the secret, and never shows
# the values (they pass through a temporary file that is deleted straight after). Production runs in the owner's main account (886963103011) since 2026-11-30.
#
#   aws login --profile Pexerearn-Main
#   .\infra\scripts\set-obpay-secret.ps1
#
# The keys come from the ObPay dashboard, API Keys: the live secret key (sk_live_..., shown once when created) and
# the webhook signing secret (whsec_...). A key that was ever pasted into a chat or an email must be replaced there
# first.
param([ValidateSet('production')][string]$Environment = 'production')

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

$current = aws secretsmanager get-secret-value --secret-id $secretId --region eu-west-1 --query SecretString --output text
if (-not $?) { throw "Could not read $secretId." }
$app = $current | ConvertFrom-Json

$secretKey = Read-Hidden 'Paste the ObPay live secret key (sk_live_...), then press Enter. It stays hidden'
# A webhook secret already in the secret is kept; it is asked for only when there is none.
$webhook = if ($app.PSObject.Properties.Name -contains 'OBPAY_LIVE_WEBHOOK_SECRET' -and $app.OBPAY_LIVE_WEBHOOK_SECRET) { $app.OBPAY_LIVE_WEBHOOK_SECRET } else { Read-Hidden 'ObPay webhook signing secret, whsec_... (hidden)' }
if ($secretKey -notmatch '^sk_live_\S{8,}$') { throw 'That is not a live secret key (it starts with sk_live_). ObPay refuses test keys.' }
if ($webhook -notmatch '^whsec_\S{8,}$') { throw 'That is not a webhook signing secret (it starts with whsec_).' }

foreach ($pair in @(@('OBPAY_LIVE_SECRET_KEY', $secretKey), @('OBPAY_LIVE_WEBHOOK_SECRET', $webhook))) {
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
Write-Host "ObPay keys saved in $secretId. Keys now in the secret: $(($app.PSObject.Properties.Name) -join ', ')"
Write-Host 'Next: terraform plan and apply in infra/terraform/new-account/production (docs/OBPAY.md).'
