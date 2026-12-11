using 'main.bicep'

param environmentName = 'test'
// From entra.ps1's output ("Application (client) id"). Leave empty until then and deploy with deployApp=false.
param entraClientId = ''
// For example 'https://foreman.contoso.com' once a custom domain is bound; empty uses the Container Apps address.
param customBaseUrl = ''
param useGitHubToken = false
