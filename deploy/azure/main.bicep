// Foreman on Azure Container Apps. One resource group per environment (test, prod).
// Deploy in two steps (docs/azure.md):
//   1. deployApp=false: registry, Key Vault, storage, identity, Container Apps environment.
//      Then put the secrets in Key Vault (entra.ps1) and push an image.
//   2. deployApp=true: the container app and its sign-in. The deploy workflow always uses this.

targetScope = 'resourceGroup'

@description('test or prod; part of every name.')
@allowed(['test', 'prod'])
param environmentName string

param location string = resourceGroup().location

@description('Create the container app and its sign-in. False on the very first run, before Key Vault has the secrets and the registry has an image.')
param deployApp bool = true

@description('Image tag in the registry, normally the git commit.')
param imageTag string = 'latest'

@description('Sortable deploy stamp (yyyyMMddHHmmss). A newer release takes the data folder over from the running one; see apps/server/src/lock.ts.')
param release string = ''

@description('Application (client) id of the Entra app registration "Foreman (<env>)" that entra.ps1 creates.')
param entraClientId string = ''

@description('Public address if a custom domain is bound; otherwise the Container Apps address is used.')
param customBaseUrl string = ''

@description('Give the Copilot runtime a GitHub token from Key Vault (foreman-github-token).')
param useGitHubToken bool = false

@description('vCPU and memory for the one replica.')
param cpu string = '1.0'
param memory string = '2Gi'

@description('Runs in parallel.')
param concurrency int = 4

var suffix = uniqueString(resourceGroup().id)
var appName = 'foreman-${environmentName}'
var tags = { app: 'foreman', environment: environmentName }

// Built-in role definition ids
var roleAcrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'
var roleKeyVaultSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6'
var roleStorageBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-foreman-${environmentName}'
  location: location
  tags: tags
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-foreman-${environmentName}'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: 'crforeman${environmentName}${suffix}'
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-foreman-${environmentName}-${take(suffix, 6)}'
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    // Losing foreman-secret-key loses every secret Foreman stores; never let it be purged.
    enablePurgeProtection: true
    softDeleteRetentionInDays: 90
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'stforeman${environmentName}${take(suffix, 8)}'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: environmentName == 'prod' ? 'Standard_ZRS' : 'Standard_LRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
    // The Azure Files mount uses the account key (managed identity for SMB mounts is a preview).
    allowSharedKeyAccess: true
  }
}

resource files 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    shareDeleteRetentionPolicy: { enabled: true, days: 14 }
  }
}

resource share 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = {
  parent: files
  name: 'foreman-data'
  properties: { shareQuota: 100 }
}

resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource backups 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'backups'
  properties: { publicAccess: 'None' }
}

resource backupRetention 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'delete-old-backups'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: ['backups/'] }
            actions: { baseBlob: { delete: { daysAfterCreationGreaterThan: 30 } } }
          }
        }
      ]
    }
  }
}

resource pullImages 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, identity.id, roleAcrPull)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleAcrPull)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource readSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, identity.id, roleKeyVaultSecretsUser)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleKeyVaultSecretsUser)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource writeBackups 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: backups
  name: guid(backups.id, identity.id, roleStorageBlobDataContributor)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleStorageBlobDataContributor)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource containerEnv 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: 'cae-foreman-${environmentName}'
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
  }
}

resource dataShare 'Microsoft.App/managedEnvironments/storages@2025-01-01' = {
  parent: containerEnv
  name: 'foreman-data'
  properties: {
    azureFile: {
      accountName: storage.name
      accountKey: storage.listKeys().keys[0].value
      shareName: share.name
      accessMode: 'ReadWrite'
    }
  }
}

var baseUrl = empty(customBaseUrl) ? 'https://${appName}.${containerEnv.properties.defaultDomain}' : customBaseUrl
var secretUrl = '${vault.properties.vaultUri}secrets/'
var vaultSecrets = concat(
  [
    { name: 'secret-key', keyVaultUrl: '${secretUrl}foreman-secret-key', identity: identity.id }
    { name: 'mcp-token', keyVaultUrl: '${secretUrl}foreman-mcp-token', identity: identity.id }
    { name: 'mcp-view-token', keyVaultUrl: '${secretUrl}foreman-mcp-view-token', identity: identity.id }
    { name: 'microsoft-provider-authentication-secret', keyVaultUrl: '${secretUrl}foreman-entra-client-secret', identity: identity.id }
  ],
  useGitHubToken ? [{ name: 'github-token', keyVaultUrl: '${secretUrl}foreman-github-token', identity: identity.id }] : []
)
var settings = concat(
  [
    { name: 'FOREMAN_HOST', value: '0.0.0.0' }
    { name: 'FOREMAN_PORT', value: '4517' }
    { name: 'FOREMAN_BASE_URL', value: baseUrl }
    { name: 'FOREMAN_DATA_DIR', value: '/data' }
    { name: 'FOREMAN_WORK_DIR', value: '/work' }
    { name: 'FOREMAN_SQLITE_JOURNAL', value: 'delete' }
    { name: 'FOREMAN_AUTH', value: 'easyauth' }
    // The practice services answer anyone; a deployed Foreman uses the real Jira and flows.
    { name: 'FOREMAN_MOCKS', value: '0' }
    { name: 'FOREMAN_RELEASE', value: release }
    { name: 'FOREMAN_CONCURRENCY', value: string(concurrency) }
    { name: 'FOREMAN_BACKUP_URL', value: '${storage.properties.primaryEndpoints.blob}${backups.name}' }
    { name: 'FOREMAN_BACKUP_CLIENT_ID', value: identity.properties.clientId }
    { name: 'FOREMAN_SECRET_KEY', secretRef: 'secret-key' }
    { name: 'FOREMAN_TOKEN', secretRef: 'mcp-token' }
    { name: 'FOREMAN_VIEW_TOKEN', secretRef: 'mcp-view-token' }
  ],
  useGitHubToken ? [{ name: 'FOREMAN_GITHUB_TOKEN', secretRef: 'github-token' }] : []
)

resource app 'Microsoft.App/containerApps@2025-01-01' = if (deployApp) {
  name: appName
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  dependsOn: [pullImages, readSecrets, writeBackups]
  properties: {
    environmentId: containerEnv.id
    workloadProfileName: 'Consumption'
    configuration: {
      // Two live revisions would be two Foremans.
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 4517
        transport: 'auto'
        allowInsecure: false
      }
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      secrets: vaultSecrets
    }
    template: {
      terminationGracePeriodSeconds: 60
      containers: [
        {
          name: 'foreman'
          image: '${registry.properties.loginServer}/foreman:${imageTag}'
          resources: { cpu: json(cpu), memory: memory }
          env: settings
          volumeMounts: [
            { volumeName: 'data', mountPath: '/data' }
            { volumeName: 'work', mountPath: '/work' }
          ]
          probes: [
            // A new release waits up to about 15 s for the old one to let go of /data before it listens.
            { type: 'Startup', httpGet: { path: '/healthz', port: 4517 }, periodSeconds: 5, failureThreshold: 36 }
            { type: 'Liveness', httpGet: { path: '/healthz', port: 4517 }, periodSeconds: 30, failureThreshold: 3 }
            { type: 'Readiness', httpGet: { path: '/healthz', port: 4517 }, periodSeconds: 10, failureThreshold: 3 }
          ]
        }
      ]
      volumes: [
        {
          name: 'data'
          storageType: 'AzureFile'
          storageName: dataShare.name
          // nobrl: SQLite's byte-range locks fail on SMB; one process per folder is guaranteed by Foreman's lock file.
          // uid/gid 1000: the image runs as the "node" user.
          mountOptions: 'nobrl,mfsymlinks,cache=strict,uid=1000,gid=1000,dir_mode=0750,file_mode=0640'
        }
        // Copilot workspaces: many small, re-creatable files that do not belong on the share.
        { name: 'work', storageType: 'EmptyDir' }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

resource signIn 'Microsoft.App/containerApps/authConfigs@2025-01-01' = if (deployApp) {
  parent: app
  name: 'current'
  properties: {
    platform: { enabled: true }
    globalValidation: {
      // The platform signs people in and passes who they are; Foreman decides who may do what,
      // and answers 401 with the sign-in address. So webhooks, MCP and the health probe need no exclusions.
      unauthenticatedClientAction: 'AllowAnonymous'
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0'
          clientId: entraClientId
          clientSecretSettingName: 'microsoft-provider-authentication-secret'
        }
        validation: { allowedAudiences: ['api://${entraClientId}', entraClientId] }
      }
    }
    login: {
      // Foreman needs the person's claims, not their tokens.
      tokenStore: { enabled: false }
      // The UI routes with #fragments.
      preserveUrlFragmentsForLogins: true
    }
    httpSettings: { requireHttps: true }
  }
}

output registryLoginServer string = registry.properties.loginServer
output registryName string = registry.name
output keyVaultName string = vault.name
output storageAccountName string = storage.name
output identityClientId string = identity.properties.clientId
output baseUrl string = baseUrl
output signInRedirectUri string = '${baseUrl}/.auth/login/aad/callback'
