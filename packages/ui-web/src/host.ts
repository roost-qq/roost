// SPDX-License-Identifier: MPL-2.0
/**
 * Fail-closed Host allow-list for the loopback WebUI server: only loopback
 * hostnames (`127.0.0.1`, `localhost`, `[::1]`) on the actual listening port
 * are accepted. Missing, malformed, external, wrong-port, userinfo-bearing or
 * duplicate Host headers are rejected before any dispatch (anti DNS-rebinding).
 * Proxy-supplied headers (X-Forwarded-*) are never consulted: callers pass the
 * raw `Host` header only.
 */

import { UiWebError } from "./errors.js";

export interface HostCheckInput {
  readonly header: string | undefined;
  readonly listenPort: number;
}

interface ParsedHost {
  readonly name: string;
  readonly port: number;
}

interface HostPortParts {
  readonly name: string;
  readonly portPart: string;
}

/** Hostnames accepted for loopback requests; the port must match the listener. */
const ALLOWED_HOST_NAMES = new Set(["127.0.0.1", "localhost"]);
const IPV6_LOOPBACK = "::1";
const HOST_NAME_PATTERN = /^[a-z0-9.-]+$/;
const IPV6_PATTERN = /^[0-9a-f:]+$/;
const HOST_PORT_PATTERN = /^\d{1,5}$/;

function rejectHost(): UiWebError {
  return new UiWebError("ROOST-E-WEB-010", "request Host is not allowed");
}

function isPresentHeader(input: HostCheckInput): boolean {
  if (typeof input.header !== "string") return false;
  if (input.header.length === 0) return false;
  return input.header.length <= 255;
}

/** Bracketed IPv6 form: `[<name>]<:port>` with a non-empty port. */
function parseBracketHost(input: HostCheckInput): ParsedHost | undefined {
  const header = input.header;
  if (typeof header !== "string") return undefined;
  const close = header.indexOf("]");
  if (close === -1) return undefined;
  const rest = header.slice(close + 1);
  if (!rest.startsWith(":")) return undefined;
  if (rest.length <= 1) return undefined;
  return parsePortPair({ name: header.slice(1, close), portPart: rest.slice(1) });
}

/** Regular-name form: `<name>:<port>`; a port is required and bare IPv6 is invalid. */
function parseNamedHost(input: HostCheckInput): ParsedHost | undefined {
  const header = input.header;
  if (typeof header !== "string") return undefined;
  const colon = header.indexOf(":");
  if (colon === -1) return undefined;
  const name = header.slice(0, colon);
  const portPart = header.slice(colon + 1);
  if (name.includes(":")) return undefined;
  if (portPart.length === 0) return undefined;
  return parsePortPair({ name, portPart });
}

function parseHostHeader(input: HostCheckInput): ParsedHost | undefined {
  const header = input.header;
  if (typeof header !== "string") return undefined;
  if (header.startsWith("[")) return parseBracketHost(input);
  return parseNamedHost(input);
}

function parsePortPair(parts: HostPortParts): ParsedHost | undefined {
  if (!HOST_PORT_PATTERN.test(parts.portPart)) return undefined;
  const port = Number(parts.portPart);
  if (!Number.isInteger(port)) return undefined;
  if (port < 1) return undefined;
  if (port > 65535) return undefined;
  return { name: parts.name.toLowerCase(), port };
}

function isAllowedLoopbackHost(host: ParsedHost): boolean {
  if (host.name === IPV6_LOOPBACK) return IPV6_PATTERN.test(host.name);
  if (!ALLOWED_HOST_NAMES.has(host.name)) return false;
  return HOST_NAME_PATTERN.test(host.name);
}

function isLoopbackRequest(input: HostCheckInput): boolean {
  if (!isPresentHeader(input)) return false;
  const parsed = parseHostHeader(input);
  if (parsed === undefined) return false;
  if (parsed.port !== input.listenPort) return false;
  return isAllowedLoopbackHost(parsed);
}

/**
 * Throws a structured 403 unless the request Host is a loopback hostname with
 * the actual listening port. Userinfo and comma-joined multi-Host values never
 * match the strict name/port grammar, and accepted names must pass the
 * character whitelist, so smuggled or spoofed Hosts fail closed.
 */
export function assertLoopbackHost(input: HostCheckInput): void {
  if (!isLoopbackRequest(input)) throw rejectHost();
}
