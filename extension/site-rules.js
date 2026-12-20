const INVALID_SITE = 'Enter a domain like example.com or a full web address.';
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class InputError extends Error {}

export function normalizeSite(input) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value || /[\\\x00-\x1f\x7f]/.test(value)) throw new InputError(INVALID_SITE);

  let url;
  try {
    const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
    url = new URL(hasScheme ? value : 'https://' + value);
  } catch {
    throw new InputError(INVALID_SITE);
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new InputError(INVALID_SITE);
  }

  const host = url.hostname.replace(/\.$/, '');
  // URL has already validated and canonicalized IP literals and IDN names.
  if (/^\[.*\]$/.test(host) || host === 'localhost') return host;
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || !labels.every(label => DNS_LABEL.test(label))) {
    throw new InputError(INVALID_SITE);
  }
  return host;
}

export function readPreferences(saved) {
  const sites = new Set();
  for (const site of Array.isArray(saved?.sites) ? saved.sites : []) {
    try {
      sites.add(normalizeSite(site));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
  }
  return { sites: [...sites], enabled: saved?.enabled !== false };
}

export function matchingSite(address, sites) {
  if (!/^https?:\/\//i.test(address || '')) return undefined;
  let host;
  try {
    host = new URL(address).hostname.replace(/\.$/, '');
  } catch {
    return undefined;
  }
  let best;
  for (const site of sites) {
    if ((host === site || host.endsWith('.' + site)) && (!best || site.length > best.length)) {
      best = site;
    }
  }
  return best;
}

export function blockedPage(baseUrl, site) {
  const page = new URL('blocked.html', baseUrl);
  page.searchParams.set('site', site);
  return page.href;
}

export function buildRules(state, baseUrl) {
  if (!state.enabled) return [];
  return state.sites.map((site, index) => ({
    id: index + 1,
    // If a parent domain and a subdomain are both saved, display the closer match.
    priority: site.split('.').length,
    action: { type: 'redirect', redirect: { url: blockedPage(baseUrl, site) } },
    condition: {
      urlFilter: '|http',
      requestDomains: site.startsWith('[') ? [site] : [site, site + '.'],
      resourceTypes: ['main_frame']
    }
  }));
}
