"use strict";

const dns = require("dns");
const net = require("net");
const { sanitizeUntrustedText } = require("./context-engine");

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata"
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

function parseIPv4(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => {
    if (!/^\d{1,3}$/.test(p)) return -1;
    return Number(p);
  });
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function isPrivateOrReservedIP(rawIp) {
  const ip = String(rawIp || "").replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4Mapped) return isPrivateOrReservedIP(v4Mapped[1]);
  const v4MappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    return isPrivateOrReservedIP(dotted);
  }

  const v4 = parseIPv4(ip);
  if (v4 !== null) {
    const a = (v4 >>> 24) & 255;
    const b = (v4 >>> 16) & 255;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && ((v4 >>> 8) & 255) === 0) return true; // 192.0.0.0/24
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ip) || ip.startsWith("fe80")) return true; // link-local fe80::/10
    if (/^f[cd][0-9a-f]{2}:/i.test(ip) || ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
    if (ip.startsWith("ff")) return true; // multicast
    return false;
  }

  return false;
}

/**
 * Synchronous structural validation for navigation/network URLs.
 * Enforces http(s) and blocks private/loopback hosts unless `allowPrivateNetworks` is explicitly enabled.
 */
function validateBrowserUrlSync(rawUrl, { allowPrivateNetworks = false } = {}) {
  const input = String(rawUrl || "").trim();
  if (!input) return { ok: false, error: "Empty URL." };

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, error: `Invalid URL: ${input}` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Blocked URL protocol "${parsed.protocol}" (only http/https permitted).` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Blocked URL containing embedded credentials." };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, error: "URL missing hostname." };

  if (!allowPrivateNetworks) {
    if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((sfx) => host.endsWith(sfx))) {
      return { ok: false, error: `Blocked private/local hostname "${host}" by default network policy.` };
    }
    if (net.isIP(host) && isPrivateOrReservedIP(host)) {
      return { ok: false, error: `Blocked private/reserved IP "${host}" by default network policy.` };
    }
  }

  return { ok: true, url: parsed.toString(), parsed, host };
}

/**
 * Async DNS-resolution SSRF guard to catch DNS rebinding or wildcard domains resolving to private IPs.
 */
async function validateBrowserUrl(rawUrl, { allowPrivateNetworks = false, skipDns = false } = {}) {
  const syncCheck = validateBrowserUrlSync(rawUrl, { allowPrivateNetworks });
  if (!syncCheck.ok) return syncCheck;

  if (!allowPrivateNetworks && !skipDns && !net.isIP(syncCheck.host)) {
    try {
      const records = await dns.promises.lookup(syncCheck.host, { all: true });
      for (const rec of records) {
        if (isPrivateOrReservedIP(rec.address)) {
          return {
            ok: false,
            error: `Blocked host "${syncCheck.host}" resolving to private/loopback address ${rec.address}.`
          };
        }
      }
    } catch {
      // Let actual navigation surface unreachable domain naturally if offline/NXDOMAIN
    }
  }

  return syncCheck;
}

/**
 * Strips injection delimiters and tags untrusted webpage output before passing to local LLMs.
 * Reuses ContextEngine's canonical `sanitizeUntrustedText` to avoid duplicate rules.
 */
function sanitizeWebText(text, maxChars = 6000) {
  return sanitizeUntrustedText(text, maxChars).trim();
}

function wrapUntrustedWebData({ url = "", title = "", content = "" }, maxChars = 6000) {
  const safeUrl = String(url || "").replace(/["<>\r\n]/g, "");
  const safeTitle = String(title || "").replace(/["<>\r\n]/g, "");
  const body = sanitizeWebText(content, maxChars);
  return `<web_data url="${safeUrl}" title="${safeTitle}" trusted="false">\n${body}\n</web_data>`;
}

const CONSEQUENTIAL_TOOL_NAMES = new Set([
  "browser_click",
  "browser_type",
  "click",
  "fill",
  "select",
  "check",
  "press",
  "upload",
  "evaluate"
]);

/**
 * Determines whether a browser/MCP tool invocation mutates external web state or submits input,
 * requiring explicit user approval before running.
 */
function classifyBrowserActionRisk(toolName, args = {}) {
  const name = String(toolName || "").toLowerCase();
  if (CONSEQUENTIAL_TOOL_NAMES.has(name)) {
    const targetDesc = args.selector || args.text || args.ref || args.url || args.name || "";
    const sensitiveCue = /\b(buy|purchase|checkout|pay|submit|login|sign\s*in|password|delete|remove|send|post|confirm|transfer)\b/i.test(
      `${targetDesc} ${args.value || ""}`
    );
    return {
      requiresConfirmation: true,
      level: sensitiveCue ? "high" : "stateful",
      summary: `${toolName}${targetDesc ? ` on "${String(targetDesc).slice(0, 60)}"` : ""}${args.value ? ` (value len ${String(args.value).length})` : ""}`
    };
  }
  return { requiresConfirmation: false, level: "read", summary: toolName };
}

module.exports = {
  isPrivateOrReservedIP,
  validateBrowserUrlSync,
  validateBrowserUrl,
  sanitizeWebText,
  wrapUntrustedWebData,
  classifyBrowserActionRisk
};
