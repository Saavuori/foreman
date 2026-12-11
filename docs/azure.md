# Running Foreman on Azure Container Apps

How Foreman is deployed for the platform team: one container on Azure Container Apps, people
signed in with Microsoft Entra ID, each either a **viewer** (sees everything, changes nothing) or
an **editor**. The design and its reasons are in [PLAN-4-azure-auth.md](../PLAN-4-azure-auth.md).

> **Not yet tried against a real Azure subscription.** The template compiles with the Bicep CLI,
> the image builds and runs, and the sign-in handling is tested with the headers Container Apps
> documents. The first real deployment is where `entra.ps1` and the workflow get exercised.

## What gets created

One resource group per environment (`test`, `prod`), from [deploy/azure/main.bicep](../deploy/azure/main.bicep):

| Resource | Name | Purpose |
|---|---|---|
| Container app | `foreman-<env>` | The server. Exactly one replica, single revision |
| Container Apps environment | `cae-foreman-<env>` | With the Azure Files share as storage `foreman-data` |
| Storage account | `stforeman<env>…` | File share `foreman-data` (the database), blob container `backups` (30 days) |
| Key Vault | `kv-foreman-<env>-…` | Every secret the app reads; purge protection on |
| Container registry | `crforeman<env>…` | Images, tagged with the git commit |
| Managed identity | `id-foreman-<env>` | Pulls images, reads Key Vault, writes backups |
| Log Analytics | `log-foreman-<env>` | Container logs, 30 days |

Key Vault secrets (made by `entra.ps1`):

| Secret | Used as |
|---|---|
| `foreman-secret-key` | `FOREMAN_SECRET_KEY`, the passphrase for Foreman's own vault. **Losing it loses every secret stored in Foreman** |
| `foreman-mcp-token` | `FOREMAN_TOKEN`: MCP clients that may edit |
| `foreman-mcp-view-token` | `FOREMAN_VIEW_TOKEN`: MCP clients that may only look |
| `foreman-entra-client-secret` | The platform's sign-in, valid one year |
| `foreman-github-token` (optional) | `FOREMAN_GITHUB_TOKEN`, with `useGitHubToken = true` |

## First-time setup (once per environment)

You need: Azure CLI, PowerShell 7, rights to create app registrations and assign app roles in
Entra, and Owner (or Contributor plus Role Based Access Control Administrator) on the resource group.

1. **Resource group and base resources.**
   ```powershell
   az group create -n rg-foreman-test -l westeurope
   az deployment group create -g rg-foreman-test -f deploy/azure/main.bicep -p deploy/azure/test.bicepparam -p deployApp=false
   ```
   Note the outputs `keyVaultName`, `registryName` and `baseUrl`.

2. **Let yourself write secrets:** give your account "Key Vault Secrets Officer" on the vault.

3. **Sign-in and secrets.**
   ```powershell
   ./deploy/azure/entra.ps1 -Environment test -KeyVault <keyVaultName> -BaseUrl <baseUrl> `
       -EditorsGroup "PP-Platform-Foreman-Editors" -ViewersGroup "PP-Platform-Foreman-Viewers"
   ```
   It prints the application (client) id. Put it in `deploy/azure/test.bicepparam` as
   `entraClientId` and commit that.

4. **First image and the app.**
   ```powershell
   az acr build --registry <registryName> --image foreman:first .
   az deployment group create -g rg-foreman-test -f deploy/azure/main.bicep -p deploy/azure/test.bicepparam -p imageTag=first release=$(Get-Date -AsUTC -Format yyyyMMddHHmmss)
   ```

5. **Deployments from GitHub.** Make an app registration for GitHub Actions with a federated
   credential for this repository and the GitHub environment `test` (subject
   `repo:<owner>/<repo>:environment:test`). Give it Contributor and Role Based Access Control
   Administrator on the resource group (the template assigns roles to the app's identity) and
   AcrPush on the registry. In the repository's GitHub environment `test`, set the variables
   `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` and
   `ACR_NAME`. For `prod`, the same, and add required reviewers to the environment.

6. **Check.** Open the address. You are sent to Microsoft sign-in and come back to the Board.
   An editor sees "Sign out" under their name; a viewer also sees "View only". Someone in neither
   group is refused by Entra at sign-in.

7. **Set Foreman up** as you would locally (Tools → Jira, Power Platform, Teams). The practice
   services are off in Azure (`FOREMAN_MOCKS=0`), so Jira must be the real one before tickets
   flow.

## Day to day

| Task | How |
|---|---|
| Deploy | Actions → Deploy to Azure → Run workflow → environment. It tests, builds the image, deploys and waits for the new revision |
| Roll back | Run the workflow from an older commit, or `az deployment group create … -p imageTag=<older sha> release=<now>` |
| Add or remove people | Add them to or remove them from the Entra groups. Takes effect at their next sign-in |
| Connect an MCP client | URL `<baseUrl>/mcp`, header `Authorization: Bearer <token>` with `foreman-mcp-token` (edit) or `foreman-mcp-view-token` (look only). The stdio bridge does not work through the platform's sign-in; connect over HTTP |
| Rotate an MCP token | `az keyvault secret set` a new value, then restart: `az containerapp revision restart -g <rg> -n foreman-<env> --revision <latest>` |
| Renew the sign-in secret (yearly) | `./deploy/azure/entra.ps1 … -RotateClientSecret`, then restart as above |
| Logs | `az containerapp logs show -g <rg> -n foreman-<env> --follow`, or Log Analytics |

**A deploy restarts Foreman.** The new container starts next to the old one, takes over the data
folder (the newer `release` wins), the old one stops itself within about 10 seconds, and the new
one starts serving. Expect up to half a minute without Foreman; runs in flight are handled as on
any restart.

## Backups and restore

Foreman copies its database every night at 02:00 UTC (`FOREMAN_BACKUP_HOUR`) and uploads it to
the `backups` blob container; copies older than 30 days are deleted. The copy is taken inside
Foreman so it is always consistent. The file share also keeps deleted files for 14 days.

To restore:

```powershell
$rg = "rg-foreman-test"; $app = "foreman-test"; $st = "<storageAccountName>"
# 1. Stop Foreman
az containerapp update -g $rg -n $app --min-replicas 0 --max-replicas 0
# 2. Fetch the copy you want
az storage blob list --account-name $st -c backups --auth-mode login -o table
az storage blob download --account-name $st -c backups -n <foreman-….db> -f foreman.db --auth-mode login
# 3. Put it in place and remove what the stopped Foreman left
$key = az storage account keys list -n $st --query "[0].value" -o tsv
az storage file upload --account-name $st --account-key $key --share-name foreman-data --source foreman.db --path foreman.db
az storage file delete --account-name $st --account-key $key --share-name foreman-data --path foreman.lock
az storage file delete --account-name $st --account-key $key --share-name foreman-data --path foreman.db-journal
# 4. Start it again
az containerapp update -g $rg -n $app --min-replicas 1 --max-replicas 1
```

Practise this once on `test`.

## Who can do what

| | Viewer | Editor |
|---|---|---|
| Board, Work, Town, Runs, Agents, Activity, Tools, settings pages | Sees them | Sees and changes them |
| Approve, deny, answer an agent | No | Yes |
| Webhook addresses (trigger and Jira) | Hidden: they contain their secret | Shown |
| Test buttons that call Jira or Power Platform with Foreman's credentials | No | Yes |

The rule is enforced in one place, the capability registry, so it holds the same for the UI, the
HTTP API and MCP. A refused call is written to the audit log.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Sign-in loop or "AADSTS50011" | The redirect URI in the app registration is not `<baseUrl>/.auth/login/aad/callback`; run `entra.ps1` again with the right `-BaseUrl` |
| "has no Foreman role" after signing in | The person is in a nested group, or in neither group. App roles need direct membership |
| New revision never becomes ready | Its log says "Another Foreman … is using /data. Waiting" with no takeover: `FOREMAN_RELEASE` was not newer than the running one. Deploy with a fresh `release` stamp |
| "A newer Foreman took over this data folder" in an old revision's log | Normal during a deploy |
| `database is locked` | The share was mounted without `nobrl`; check the volume's mount options |
| Revision fails with a Key Vault reference error | A secret is missing in Key Vault, or the identity lacks "Key Vault Secrets User" |
