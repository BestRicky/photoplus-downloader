import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const blockedHosts = new Set(["live.photoplus.cn", "pb.plusx.cn"]);

function normalizeHost(value) {
  return typeof value === "string"
    ? value.trim().replace(/\.$/u, "").toLowerCase()
    : undefined;
}

function assertHostAllowed(host, transport) {
  const normalized = normalizeHost(host);

  if (normalized && blockedHosts.has(normalized)) {
    throw new Error(
      `Offline test gate blocked ${transport} access to ${normalized}`,
    );
  }
}

function requestHost(value) {
  if (value instanceof URL) {
    return value.hostname;
  }

  if (typeof value === "string") {
    try {
      return new URL(value).hostname;
    } catch {
      return undefined;
    }
  }

  if (value && typeof value === "object") {
    if (typeof value.url === "string") {
      try {
        return new URL(value.url).hostname;
      } catch {
        return undefined;
      }
    }

    if (typeof value.hostname === "string") {
      return value.hostname;
    }

    if (typeof value.host === "string") {
      try {
        return new URL(`http://${value.host}`).hostname;
      } catch {
        return value.host;
      }
    }
  }

  return undefined;
}

function assertRequestAllowed(arguments_, transport) {
  for (const argument of arguments_) {
    assertHostAllowed(requestHost(argument), transport);
  }
}

function guardRequest(module, method, transport) {
  const original = module[method];

  module[method] = function guardedRequest(...arguments_) {
    assertRequestAllowed(arguments_, transport);
    return Reflect.apply(original, this, arguments_);
  };
}

function guardDnsMethod(target, method, transport) {
  const original = target[method];

  if (typeof original !== "function") {
    return;
  }

  target[method] = function guardedDns(host, ...arguments_) {
    assertHostAllowed(host, transport);
    return Reflect.apply(original, this, [host, ...arguments_]);
  };
}

const originalFetch = globalThis.fetch;

globalThis.fetch = function guardedFetch(input, init) {
  assertHostAllowed(requestHost(input), "fetch");
  return originalFetch(input, init);
};

guardRequest(http, "request", "http.request");
guardRequest(http, "get", "http.get");
guardRequest(https, "request", "https.request");
guardRequest(https, "get", "https.get");

const dnsMethods = [
  "lookup",
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTxt",
];

for (const method of dnsMethods) {
  guardDnsMethod(dns, method, `dns.${method}`);
  guardDnsMethod(dnsPromises, method, `dns.promises.${method}`);
  guardDnsMethod(dns.Resolver.prototype, method, `dns.Resolver.${method}`);
  guardDnsMethod(
    dnsPromises.Resolver.prototype,
    method,
    `dns.promises.Resolver.${method}`,
  );
}

syncBuiltinESMExports();
