# Account move (owner, 2026-11-30; docs/MIGRATION.md): copies the production database from the old account's Aurora
# to the new account's RDS with pg_dump and pg_restore, on the temporary helper instances (modules/pexa/db-move.tf).
# Commands run through Session Manager; database passwords are read on the helper from Secrets Manager and never
# shown. The dump goes to the new account's private transfer bucket (deleted after 3 days at the latest).
#
#   .\infra\scripts\db-move.ps1 dump              old account: dump to the transfer bucket, prints the dump name
#   .\infra\scripts\db-move.ps1 restore <name>    new account: restore that dump into the EMPTY new database
#   .\infra\scripts\db-move.ps1 reset-new [-Confirm RESET]   new account: drop and recreate the new database (rehearsal only)
#
# Then, on the new account: the migrate function's "migrate", "check-keys" and "fingerprint".
param(
  [Parameter(Mandatory = $true)][ValidateSet('dump', 'restore', 'reset-new')][string]$Action,
  [string]$Name,
  # reset-new only: pass RESET to confirm without the prompt.
  [string]$Confirm
)
$ErrorActionPreference = 'Stop'
$region = 'eu-west-1'
$bucket = 'pexa-production-db-move-886963103011'
$old = @{ Profile = 'Pexerearn'; Account = '931115508621' }
$new = @{ Profile = 'Pexerearn-Main'; Account = '886963103011' }

function Assert-Account($target) {
  $id = aws sts get-caller-identity --profile $target.Profile --query Account --output text
  if ($LASTEXITCODE -ne 0 -or $id -ne $target.Account) { throw "Profile $($target.Profile) is account '$id', expected $($target.Account)." }
}

function Get-Helper($target) {
  $id = aws ec2 describe-instances --profile $target.Profile --region $region `
    --filters 'Name=tag:Name,Values=pexa-production-db-move' 'Name=instance-state-name,Values=running' `
    --query 'Reservations[0].Instances[0].InstanceId' --output text
  if (-not $id -or $id -eq 'None') { throw "No running helper in $($target.Account). Apply with db_move_helper = true first." }
  $id
}

# Runs a bash script on the helper and prints its output; fails if the script fails.
function Invoke-Helper($target, [string]$script, [int]$timeoutSeconds = 3600) {
  $instance = Get-Helper $target
  $lines = $script -split "`r?`n" | Where-Object { $_ -ne '' }
  $params = @{ commands = @($lines); executionTimeout = @("$timeoutSeconds") } | ConvertTo-Json -Compress
  $tmp = Join-Path $env:TEMP ("pexa-ssm-" + [guid]::NewGuid().ToString('N') + '.json')
  [System.IO.File]::WriteAllText($tmp, $params, (New-Object System.Text.UTF8Encoding $false))
  try {
    $cmd = aws ssm send-command --profile $target.Profile --region $region --instance-ids $instance `
      --document-name AWS-RunShellScript --parameters "file://$tmp" --timeout-seconds 600 `
      --query Command.CommandId --output text
  } finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
  if ($LASTEXITCODE -ne 0) { throw 'send-command failed.' }
  do {
    Start-Sleep -Seconds 10
    $r = aws ssm get-command-invocation --profile $target.Profile --region $region --command-id $cmd --instance-id $instance --output json | ConvertFrom-Json
  } while ($r.Status -in 'Pending', 'InProgress', 'Delayed')
  $r.StandardOutputContent
  if ($r.StandardErrorContent) { "--- stderr ---"; $r.StandardErrorContent }
  if ($r.Status -ne 'Success') { throw "The helper command ended with status $($r.Status)." }
}

$connect = @'
set -euo pipefail
S=$(aws secretsmanager get-secret-value --region eu-west-1 --secret-id pexa-production/database --query SecretString --output text)
export PGHOST=$(jq -r .host <<<"$S") PGPORT=$(jq -r .port <<<"$S") PGUSER=$(jq -r .username <<<"$S") PGPASSWORD=$(jq -r .password <<<"$S") PGDATABASE=$(jq -r .dbname <<<"$S") PGSSLMODE=require
unset S
command -v pg_dump >/dev/null || { echo "PostgreSQL client not installed yet (wait for the helper's first boot)"; exit 1; }
pg_dump --version | grep -q ' 17\.' || { echo "pg_dump is not version 17"; exit 1; }
'@

switch ($Action) {
  'dump' {
    Assert-Account $old
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
    $file = "pexa-$stamp.dump"
    Invoke-Helper $old ($connect + @"

F=/var/tmp/$file
trap 'shred -u "`$F" 2>/dev/null || true' EXIT
pg_dump -Fc -Z 6 -f "`$F"
SHA=`$(sha256sum "`$F" | cut -d' ' -f1)
echo "dump: $file size: `$(stat -c %s "`$F") bytes sha256: `$SHA"
pg_restore -l "`$F" | grep -c 'TABLE DATA' | sed 's/^/tables with data: /'
aws s3 cp "`$F" "s3://$bucket/$file" --sse AES256 --metadata sha256=`$SHA --only-show-errors
echo "uploaded to s3://$bucket/$file"
"@)
    "Next: .\infra\scripts\db-move.ps1 restore $file"
  }
  'restore' {
    if (-not $Name -or $Name -notmatch '^pexa-\d{8}-\d{6}\.dump$') { throw 'Pass the dump name printed by the dump step, e.g. pexa-20261201-221500.dump.' }
    Assert-Account $new
    Invoke-Helper $new ($connect + @"

F=/var/tmp/$Name
trap 'shred -u "`$F" 2>/dev/null || true; rm -f /var/tmp/restore.list' EXIT
aws s3 cp "s3://$bucket/$Name" "`$F" --only-show-errors
WANT=`$(aws s3api head-object --bucket $bucket --key $Name --query Metadata.sha256 --output text)
GOT=`$(sha256sum "`$F" | cut -d' ' -f1)
[ "`$WANT" = "`$GOT" ] || { echo "sha256 mismatch: `$WANT vs `$GOT"; exit 1; }
echo "sha256 ok: `$GOT"
N=`$(psql -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
[ "`$N" = "0" ] || { echo "The new database is not empty (`$N tables). Nothing restored."; exit 1; }
[ "`$(psql -tAc "SELECT count(*) FROM pg_roles WHERE rolname = 'zentrix_app'")" = "1" ] || psql -v ON_ERROR_STOP=1 -c "CREATE ROLE zentrix_app NOLOGIN;"
psql -v ON_ERROR_STOP=1 -c "GRANT zentrix_app TO CURRENT_USER;"
pg_restore -l "`$F" | grep -v -E 'EXTENSION - plpgsql|COMMENT - EXTENSION plpgsql|COMMENT - SCHEMA public' > /var/tmp/restore.list
pg_restore --exit-on-error --single-transaction -L /var/tmp/restore.list -d "`$PGDATABASE" "`$F"
echo "restored; tables now: `$(psql -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
"@)
    'Next, on the new account migrate function: migrate (nothing pending), check-keys, fingerprint.'
  }
  'reset-new' {
    Assert-Account $new
    $answer = if ($Confirm) { $Confirm } else { Read-Host 'This DELETES the database in the NEW account (886963103011) only. Type RESET to go on' }
    if ($answer -ne 'RESET') { throw 'Cancelled.' }
    Invoke-Helper $new ($connect + @'

psql -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS pexa WITH (FORCE);" -c "CREATE DATABASE pexa;"
echo "new database emptied"
'@)
  }
}
