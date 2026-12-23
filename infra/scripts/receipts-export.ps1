# Downloads every receipt from production (owner, 2026-12-23, for the Uganda Revenue Authority): the register as CSV
# and the receipts as PDFs in parts, through the migrate function's read-only "receipts-export" action.
# Usage: .\infra\scripts\receipts-export.ps1 [-OutDir folder]  (default: Documents\Pexerearn-receipts, never inside the repository: the files hold members' details) [-Size 250]
# Needs: aws login --profile Pexerearn-Main. Nothing on the site changes.
param(
  [string]$OutDir = "$HOME\Documents\Pexerearn-receipts",
  [int]$Size = 250,
  [string]$Profile = "Pexerearn-Main",
  [string]$Region = "eu-west-1",
  [string]$Function = "pexa-production-migrate"
)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $OutDir | Out-Null
$tmp = Join-Path $OutDir ".answer.json"
$req = Join-Path $OutDir ".request.json"

function Invoke-Export([int]$Part) {
  $payload = @{ action = "receipts-export"; part = $Part; size = $Size } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText((Resolve-Path $OutDir).Path + "\.request.json", $payload)
  $err = aws lambda invoke --function-name $Function --payload "fileb://$req" --cli-read-timeout 310 `
    --profile $Profile --region $Region $tmp --query FunctionError --output text
  $answer = Get-Content $tmp -Raw | ConvertFrom-Json
  if ($err -and $err -ne "None") { throw "Part ${Part}: $($answer.errorMessage)" }
  return $answer
}

$head = Invoke-Export 0
$stamp = Get-Date -Format "yyyy-MM-dd"
[System.IO.File]::WriteAllBytes((Resolve-Path $OutDir).Path + "\receipts-register-$stamp.csv", [Convert]::FromBase64String($head.csvBase64))
Write-Output "Receipts: $($head.count), PDF parts: $($head.parts) of up to $Size"
for ($p = 1; $p -le $head.parts; $p++) {
  $a = Invoke-Export $p
  $name = "receipts-part-{0:D3}-{1}-to-{2}.pdf" -f $p, $a.first, $a.last
  [System.IO.File]::WriteAllBytes((Resolve-Path $OutDir).Path + "\$name", [Convert]::FromBase64String($a.pdfBase64))
  Write-Output "  $name ($($a.receipts) receipts)"
}
Remove-Item $tmp, $req -ErrorAction SilentlyContinue
Write-Output "Saved in $((Resolve-Path $OutDir).Path)"
