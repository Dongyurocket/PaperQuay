export function isCloudQaEndpoint(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) return false;
  try {
    const url = new URL(baseUrl);
    return !['localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase()) &&
      !/^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  } catch {
    return false;
  }
}
