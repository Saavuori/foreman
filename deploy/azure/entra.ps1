<#
.SYNOPSIS
    One-time setup for a Foreman environment: the Entra app registration people sign in with, its
    two app roles, and the secrets the container app reads from Key Vault.

.DESCRIPTION
    Run after the first Bicep deployment (deployApp=false), which creates the Key Vault. Safe to run
    again: an existing app registration is updated, and secrets that already exist are kept (the
    Entra client secret only with -RotateClientSecret).

    Needs: Azure CLI signed in (az login) as someone who may create app registrations and assign
    app roles in Entra, and who has "Key Vault Secrets Officer" on the vault.

.EXAMPLE
    ./entra.ps1 -Environment test -KeyVault kv-foreman-test-abc123 `
        -BaseUrl https://foreman-test.<env>.azurecontainerapps.io `
        -EditorsGroup "PP-Platform-Foreman-Editors" -ViewersGroup "PP-Platform-Foreman-Viewers"
#>
param(
    [Parameter(Mandatory)] [ValidateSet("test", "prod")] [string] $Environment,
    [Parameter(Mandatory)] [string] $KeyVault,
    [Parameter(Mandatory)] [string] $BaseUrl,
    [string] $EditorsGroup,
    [string] $ViewersGroup,
    [switch] $RotateClientSecret
)
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true

$displayName = "Foreman ($Environment)"
$redirect = "$($BaseUrl.TrimEnd('/'))/.auth/login/aad/callback"
# Fixed ids, so running the script again updates the roles instead of making new ones.
$roles = @(
    @{ id = "6f1c2b40-6a52-4c4a-9d0e-0f0e1a000001"; value = "Foreman.Viewer"; displayName = "Foreman viewer"; description = "Sees everything in Foreman but cannot change anything."; allowedMemberTypes = @("User"); isEnabled = $true },
    @{ id = "6f1c2b40-6a52-4c4a-9d0e-0f0e1a000002"; value = "Foreman.Editor"; displayName = "Foreman editor"; description = "Uses Foreman fully: agents, settings, approvals."; allowedMemberTypes = @("User"); isEnabled = $true }
)
$rolesFile = New-TemporaryFile
$roles | ConvertTo-Json -Depth 5 -AsArray | Set-Content $rolesFile

Write-Host "App registration '$displayName'"
$appId = az ad app list --display-name $displayName --query "[0].appId" -o tsv
if (-not $appId) {
    $appId = az ad app create --display-name $displayName --sign-in-audience AzureADMyOrg --web-redirect-uris $redirect --enable-id-token-issuance true --app-roles "@$rolesFile" --query appId -o tsv
} else {
    az ad app update --id $appId --web-redirect-uris $redirect --enable-id-token-issuance true --app-roles "@$rolesFile" | Out-Null
}
Remove-Item $rolesFile
az ad app update --id $appId --identifier-uris "api://$appId" | Out-Null

# The enterprise application: "Assignment required" keeps anyone without a role from signing in at all.
$spId = az ad sp list --filter "appId eq '$appId'" --query "[0].id" -o tsv
if (-not $spId) { $spId = az ad sp create --id $appId --query id -o tsv }
az ad sp update --id $spId --set appRoleAssignmentRequired=true | Out-Null

function Set-VaultSecret([string] $name, [string] $value) {
    $file = New-TemporaryFile
    try {
        # From a file, so the value never appears on a command line.
        Set-Content -NoNewline -Path $file -Value $value
        az keyvault secret set --vault-name $KeyVault --name $name --file $file --query id -o tsv | Out-Null
    } finally {
        Remove-Item $file
    }
}
function Test-VaultSecret([string] $name) {
    $id = az keyvault secret list --vault-name $KeyVault --query "[?name=='$name'].id | [0]" -o tsv
    return [bool] $id
}
function New-RandomSecret {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    return [Convert]::ToBase64String($bytes)
}

if ($RotateClientSecret -or -not (Test-VaultSecret "foreman-entra-client-secret")) {
    Write-Host "Client secret for sign-in (valid one year) -> foreman-entra-client-secret"
    $secret = az ad app credential reset --id $appId --display-name "Container Apps sign-in" --years 1 --append --query password -o tsv
    Set-VaultSecret "foreman-entra-client-secret" $secret
}
foreach ($name in "foreman-secret-key", "foreman-mcp-token", "foreman-mcp-view-token") {
    if (Test-VaultSecret $name) { Write-Host "$name exists; kept"; continue }
    Write-Host "$name -> new random value"
    Set-VaultSecret $name (New-RandomSecret)
}

function Grant-Role([string] $group, [string] $roleId) {
    $groupId = az ad group show --group $group --query id -o tsv
    $already = az rest --method GET --url "https://graph.microsoft.com/v1.0/servicePrincipals/$spId/appRoleAssignedTo" --query "value[?principalId=='$groupId' && appRoleId=='$roleId'] | length(@)" -o tsv
    if ($already -ne "0") { Write-Host "$group already has the role"; return }
    $body = @{ principalId = $groupId; resourceId = $spId; appRoleId = $roleId } | ConvertTo-Json -Compress
    $file = New-TemporaryFile
    Set-Content -Path $file -Value $body
    az rest --method POST --url "https://graph.microsoft.com/v1.0/servicePrincipals/$spId/appRoleAssignedTo" --headers "Content-Type=application/json" --body "@$file" | Out-Null
    Remove-Item $file
    Write-Host "$group -> role granted"
}
if ($ViewersGroup) { Grant-Role $ViewersGroup $roles[0].id }
if ($EditorsGroup) { Grant-Role $EditorsGroup $roles[1].id }

Write-Host ""
Write-Host "Application (client) id: $appId"
Write-Host "Put it in deploy/azure/$Environment.bicepparam as entraClientId, then deploy with deployApp=true."
Write-Host "Groups must hold their members directly: nested groups do not pass on app roles."
