/** The documented deployment-scoped URL encodes the single model that endpoint can serve. */
export function azureDeploymentFromEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const match = /^\/openai\/deployments\/([a-zA-Z0-9._-]+)\/?$/.exec(url.pathname);
    if (!match) return null;

    return {
      model: match[1],
      baseURL: url.origin + url.pathname.replace(/\/$/, ''),
      apiVersion: url.searchParams.get('api-version') || '2024-10-21',
    };
  } catch {
    return null;
  }
}

export function getConfiguredAzureDeployment() {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  return endpoint && process.env.AZURE_OPENAI_API_KEY ? azureDeploymentFromEndpoint(endpoint) : null;
}
