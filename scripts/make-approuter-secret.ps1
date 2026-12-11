# Builds the VCAP_SERVICES secret the Approuter needs, by reading the XSUAA
# credentials out of the existing binding Secret (sap-cra-xsuaa-binding) and
# wrapping them in the VCAP_SERVICES JSON shape the approuter understands.
#
# Run from the project root:  ./scripts/make-approuter-secret.ps1
# Re-run any time the XSUAA binding is rotated.

$ErrorActionPreference = 'Stop'
$ns      = 'sap-cra'
$binding = 'sap-cra-xsuaa-binding'
$target  = 'sap-cra-approuter-secrets'

function Get-SecretVal([string]$key) {
  $b64 = kubectl get secret $binding -n $ns -o jsonpath="{.data.$key}" 2>$null
  if ([string]::IsNullOrWhiteSpace($b64)) { return $null }
  [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
}

# Pull the credential fields (some may be absent depending on the plan).
$cred = [ordered]@{}
foreach ($k in 'clientid','clientsecret','url','uaadomain','xsappname',
                'verificationkey','identityzone','apiurl','certurl','credential-type') {
  $v = Get-SecretVal $k
  if ($null -ne $v) { $cred[$k] = $v }
}
$cred['tenantmode'] = 'dedicated'

if (-not $cred['clientid'] -or -not $cred['url']) {
  throw "Could not read clientid/url from secret '$binding' in namespace '$ns'. Is the binding READY?"
}

$vcap = @{
  xsuaa = @(@{
    name        = 'sap-cra-xsuaa'
    label       = 'xsuaa'
    tags        = @('xsuaa')
    credentials = $cred
  })
}
$json = $vcap | ConvertTo-Json -Depth 10 -Compress

# Write to a temp file (avoids PowerShell/kubectl quoting issues), create the
# secret, then shred the temp file since it holds the client secret.
$tmp = Join-Path $env:TEMP ("vcap_services_{0}.json" -f [guid]::NewGuid())
try {
  Set-Content -Path $tmp -Value $json -Encoding utf8 -NoNewline
  kubectl delete secret $target -n $ns --ignore-not-found | Out-Null
  kubectl create secret generic $target -n $ns --from-file=VCAP_SERVICES=$tmp
  Write-Host "Created secret '$target' in namespace '$ns'." -ForegroundColor Green
}
finally {
  if (Test-Path $tmp) { Remove-Item $tmp -Force }
}
