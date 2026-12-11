'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');

const NATIVE_FETCH = globalThis.fetch;
const MAX_SAFE_REDIRECTS = 5;
const SAFE_REMOTE_DOWNLOAD_HEADERS = new Set([
  'accept',
  'accept-language',
  'authorization',
  'if-modified-since',
  'if-none-match',
  'range',
  'referer',
  'user-agent',
  'zotero-api-key',
  'zotero-api-version',
]);

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function ipv4FromHexGroups(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function parseIpv6Groups(rawIp) {
  const ip = String(rawIp ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (net.isIP(ip) !== 6) return null;
  let working = ip;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const octets = v4Part.split('.').map((octet) => Number(octet));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((part) => parseInt(part, 16));
  if (groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  return groups;
}

function isPrivateOrReservedIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  // ::/96 covers :: (unspecified), ::1 (loopback), and deprecated IPv4-compatible ::w.x.y.z
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateOrReservedIpv4(ipv4FromHexGroups(g[6], g[7]));
  }
  // ::ffff:0:0:0/96 SIIT translated IPv4
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateOrReservedIpv4(ipv4FromHexGroups(g[6], g[7]));
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateOrReservedIpv4(ipv4FromHexGroups(g[6], g[7]));
  }
  // 64:ff9b:1::/48 NAT64 local-use prefix
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true;
  // 2002::/16 6to4 embedding an IPv4 address
  if (g[0] === 0x2002) {
    return isPrivateOrReservedIpv4(ipv4FromHexGroups(g[1], g[2]));
  }
  // 100::/64 Discard-Only (RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // 2001:db8::/32 Documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // fc00::/7 Unique Local Addresses
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 Link-Local & fec0::/10 deprecated Site-Local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 Multicast
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) return isPrivateOrReservedIpv4(ip);
  if (family === 6) return isPrivateOrReservedIpv6(ip);
  return false;
}

/** @param {string} rawUrl @param {{ lookup?: Function; failClosedOnLookupError?: boolean }} [options] */
async function resolveAndValidateRemoteUrl(rawUrl, { lookup, failClosedOnLookupError } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw codedError('SSRF_BLOCKED', 'Invalid remote download URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw codedError('SSRF_BLOCKED', 'Only http and https URLs can be downloaded');
  }
  if (parsed.username || parsed.password) {
    throw codedError('SSRF_BLOCKED', 'URLs with embedded credentials are not allowed');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) {
    throw codedError('SSRF_BLOCKED', 'Remote download URL is missing a host');
  }
  if (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
  ) {
    throw codedError('SSRF_BLOCKED', `Refusing to download from local or private host: ${hostname}`);
  }
  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    if (isPrivateOrReservedIp(hostname)) {
      throw codedError('SSRF_BLOCKED', `Refusing to download from private/loopback IP: ${hostname}`);
    }
    return { parsed, addresses: [{ address: hostname, family: ipFamily }] };
  }

  const effectiveLookup = lookup === undefined ? dns.promises.lookup : lookup;
  const shouldFailClosed = failClosedOnLookupError ?? (lookup !== undefined || globalThis.fetch === NATIVE_FETCH);
  if (typeof effectiveLookup === 'function') {
    let resolved;
    try {
      resolved = await effectiveLookup(hostname, { all: true });
    } catch (error) {
      if (error?.code === 'SSRF_BLOCKED') throw error;
      if (shouldFailClosed) {
        throw codedError('SSRF_BLOCKED', `Refusing to download from unresolvable host: ${hostname}`, error);
      }
      return { parsed, addresses: [] };
    }
    const records = (Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []))
      .filter((record) => record && typeof record.address === 'string' && record.address.trim());
    if (records.length === 0) {
      throw codedError('SSRF_BLOCKED', `Refusing to download from host with no DNS records: ${hostname}`);
    }
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        throw codedError('SSRF_BLOCKED', `Refusing to download from host resolving to private IP: ${hostname}`);
      }
    }
    return { parsed, addresses: records };
  }
  return { parsed, addresses: [] };
}

async function assertSafeRemoteUrl(rawUrl, options = {}) {
  const { parsed } = await resolveAndValidateRemoteUrl(rawUrl, options);
  return parsed;
}

function sanitizeDownloadHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const clean = {};
  for (const [key, value] of Object.entries(headers)) {
    const normalizedKey = String(key).trim().toLowerCase();
    if (!SAFE_REMOTE_DOWNLOAD_HEADERS.has(normalizedKey)) continue;
    if (typeof value !== 'string') continue;
    if (/[\r\n]/.test(value)) continue;
    clean[key] = value;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

// 外部元数据请求是后台增强，不应让 UI 或导入流程无限等待。
const DEFAULT_JSON_TIMEOUT_MS = 15_000;
const DEFAULT_JSON_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
const ERROR_BODY_MAX_BYTES = 64 * 1024;

function codedError(code, message, cause) {
  /** @type {Error & { code?: string; cause?: unknown }} */
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function resolveLimit(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : fallback;
}

function combineSignals(signal, timeoutMs) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 0;
  const timeoutSignal = timeout > 0 ? AbortSignal.timeout(timeout) : null;
  if (!timeoutSignal) return { signal, timeoutSignal: null };
  if (!signal) return { signal: timeoutSignal, timeoutSignal };
  return { signal: AbortSignal.any([signal, timeoutSignal]), timeoutSignal };
}

function timeoutError(label, timeoutMs, cause) {
  return codedError('HTTP_TIMEOUT', `${label} request timed out after ${timeoutMs} ms`, cause);
}

function cancelledError(label, cause) {
  return codedError('CANCELLED', `${label} request was cancelled`, cause);
}

function tooLargeError(label, maxBytes) {
  return codedError(
    'HTTP_RESPONSE_TOO_LARGE',
    `${label} response exceeds the ${maxBytes} byte limit`,
  );
}

function mapTransferError(error, { label, timeoutMs, signal }) {
  if (error?.code) return error;
  if (error?.name === 'TimeoutError' || (error?.name === 'AbortError' && !signal?.aborted)) {
    return timeoutError(label, timeoutMs, error);
  }
  if (signal?.aborted) return cancelledError(label, error);
  return error;
}

/** @param {string} url @param {Record<string, any>} [options] */
async function fetchWithTimeout(url, { headers, timeoutMs, signal, label = 'HTTP', redirect } = {}) {
  const combined = combineSignals(signal, timeoutMs);
  try {
    return await fetch(url, {
      ...(headers ? { headers } : {}),
      ...(redirect ? { redirect } : {}),
      signal: combined.signal,
    });
  } catch (error) {
    if (combined.timeoutSignal?.aborted) throw timeoutError(label, timeoutMs, error);
    if (signal?.aborted) throw cancelledError(label, error);
    throw codedError(
      'HTTP_REQUEST_FAILED',
      `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

async function readTextLimited(response, label, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw tooLargeError(label, maxBytes);
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLargeError(label, maxBytes);
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLargeError(label, maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * 元数据 JSON 请求：超时 + 声明长度/流式累计上限。返回解析后的对象。
 * @param {string} url
 * @param {string} label
 * @param {{ headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal }} [options]
 */
async function fetchJsonLimited(url, label, {
  headers,
  timeoutMs = DEFAULT_JSON_TIMEOUT_MS,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
  signal,
} = {}) {
  const response = await fetchWithTimeout(url, { headers, timeoutMs, signal, label });

  let text;
  try {
    text = await readTextLimited(response, label, maxBytes);
  } catch (error) {
    throw mapTransferError(error, { label, timeoutMs, signal });
  }

  if (!response.ok) {
    throw codedError('HTTP_STATUS', `${label} HTTP ${response.status}: ${text.slice(0, 500)}`);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw codedError(
      'HTTP_INVALID_JSON',
      `${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/**
 * 流式下载到磁盘：先写同目录 partial 文件，成功后改名；超时、超限或流错误
 * 都会删除半成品，不会留下可被误当成完整 PDF 的文件。
 */
/** @param {URL} parsedUrl @param {Array<{ address: string; family?: number }>} addresses @param {Record<string, any>} [options] */
function requestWithPinnedLookup(parsedUrl, addresses, { headers, timeoutMs, signal, label = 'HTTP' } = {}) {
  const combined = combineSignals(signal, timeoutMs);
  const transport = parsedUrl.protocol === 'https:' ? https : http;
  const pinnedList = addresses
    .map((entry) => ({
      address: entry.address,
      family: entry.family || net.isIP(entry.address) || 4,
    }))
    .filter((entry) => entry.address && !isPrivateOrReservedIp(entry.address));

  return new Promise((resolve, reject) => {
    const reqOptions = {
      method: 'GET',
      headers,
      signal: combined.signal,
      ...(pinnedList.length > 0
        ? {
            lookup(_hostname, opts, cb) {
              const callback = typeof opts === 'function' ? opts : cb;
              const optionsObj = typeof opts === 'object' && opts !== null ? opts : {};
              if (optionsObj.all) {
                callback(null, pinnedList);
              } else {
                const chosen = pinnedList[0];
                callback(null, chosen.address, chosen.family);
              }
            },
          }
        : {}),
    };

    const req = transport.request(parsedUrl, reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) {
          for (const item of v) responseHeaders.append(k, item);
        } else if (v !== undefined) {
          responseHeaders.set(k, String(v));
        }
      }
      const webBody = Readable.toWeb(res);
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: responseHeaders,
        body: webBody,
        async text() {
          const chunks = [];
          for await (const chunk of res) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return Buffer.concat(chunks).toString('utf8');
        },
      });
    });

    req.on('error', (error) => {
      if (combined.timeoutSignal?.aborted) {
        reject(timeoutError(label, timeoutMs, error));
        return;
      }
      if (signal?.aborted) {
        reject(cancelledError(label, error));
        return;
      }
      reject(codedError(
        'HTTP_REQUEST_FAILED',
        `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
        error,
      ));
    });
    req.end();
  });
}

/** @param {string} url @param {Record<string, any>} [options] */
async function fetchWithSafeRedirects(url, { headers, timeoutMs, signal, label, lookup } = {}) {
  const totalBudgetMs = resolveLimit(timeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const deadline = Date.now() + totalBudgetMs;
  let validated = await resolveAndValidateRemoteUrl(url, { lookup });
  let currentUrl = validated.parsed.toString();
  let currentOrigin = validated.parsed.origin;
  let activeHeaders = sanitizeDownloadHeaders(headers);

  for (let hop = 0; hop <= MAX_SAFE_REDIRECTS; hop += 1) {
    const remainingMs = Math.max(1, deadline - Date.now());
    if (Date.now() > deadline) {
      throw timeoutError(label, totalBudgetMs);
    }
    const usePinnedTransport = globalThis.fetch === NATIVE_FETCH && validated.addresses.length > 0;
    const response = usePinnedTransport
      ? await requestWithPinnedLookup(validated.parsed, validated.addresses, {
          headers: activeHeaders,
          timeoutMs: remainingMs,
          signal,
          label,
        })
      : await fetchWithTimeout(currentUrl, {
          headers: activeHeaders,
          timeoutMs: remainingMs,
          signal,
          label,
          redirect: 'manual',
        });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) return response;
      await response.body?.cancel?.().catch(() => {});
      if (hop === MAX_SAFE_REDIRECTS) {
        throw codedError('HTTP_TOO_MANY_REDIRECTS', `${label} exceeded maximum redirect hops`);
      }
      let nextUrlString;
      try {
        nextUrlString = new URL(location, currentUrl).toString();
      } catch {
        throw codedError('SSRF_BLOCKED', 'Malformed redirect location header');
      }
      validated = await resolveAndValidateRemoteUrl(nextUrlString, { lookup });
      const nextParsed = validated.parsed;
      if (nextParsed.origin !== currentOrigin && activeHeaders) {
        const stripped = { ...activeHeaders };
        for (const key of Object.keys(stripped)) {
          if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'zotero-api-key') {
            delete stripped[key];
          }
        }
        activeHeaders = Object.keys(stripped).length > 0 ? stripped : undefined;
      }
      currentUrl = nextParsed.toString();
      currentOrigin = nextParsed.origin;
      continue;
    }
    return response;
  }
  throw codedError('HTTP_TOO_MANY_REDIRECTS', `${label} exceeded maximum redirect hops`);
}

/** @param {string} url @param {string} targetPath @param {{ headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal; label?: string; ssrfGuard?: boolean; lookup?: Function }} [options] */
async function downloadUrlToFile(url, targetPath, {
  headers,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  maxBytes = DEFAULT_DOWNLOAD_MAX_BYTES,
  signal,
  label = 'Remote download',
  ssrfGuard = false,
  lookup,
} = {}) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const response = ssrfGuard
    ? await fetchWithSafeRedirects(url, { headers, timeoutMs, signal, label, lookup })
    : await fetchWithTimeout(url, { headers, timeoutMs, signal, label });

  if (!response.ok) {
    const text = await readTextLimited(response, label, ERROR_BODY_MAX_BYTES).catch(() => '');
    throw codedError(
      'HTTP_STATUS',
      `${label} returned HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
    );
  }

  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw tooLargeError(label, maxBytes);
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw tooLargeError(label, maxBytes);
    await fsp.writeFile(targetPath, buffer);
    return { bytes: buffer.length };
  }

  const partialPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.partial`;
  let handle;

  try {
    handle = await fsp.open(partialPath, 'wx', 0o600);
    const reader = response.body.getReader();
    let total = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLargeError(label, maxBytes);
        }
        await handle.write(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    await handle.sync();
    await handle.close();
    handle = undefined;
    await fsp.rename(partialPath, targetPath);
    return { bytes: total };
  } catch (error) {
    throw mapTransferError(error, { label, timeoutMs, signal });
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(partialPath, { force: true }).catch(() => {});
  }
}

module.exports = {
  DEFAULT_DOWNLOAD_MAX_BYTES,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_JSON_MAX_BYTES,
  DEFAULT_JSON_TIMEOUT_MS,
  assertSafeRemoteUrl,
  downloadUrlToFile,
  fetchJsonLimited,
  fetchWithTimeout,
  isPrivateOrReservedIp,
  readTextLimited,
  resolveLimit,
  sanitizeDownloadHeaders,
};
