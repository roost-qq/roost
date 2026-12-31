// SPDX-License-Identifier: MPL-2.0
/**
 * Structured web/sandbox errors with HTTP status mapping.
 * Messages are static or redacted: never secrets, stacks or internal paths.
 */
export type UiWebErrorCode =
  | "ROOST-E-WEB-001" // route not found
  | "ROOST-E-WEB-002" // method not allowed
  | "ROOST-E-WEB-003" // malformed JSON body
  | "ROOST-E-WEB-004" // unsupported media type
  | "ROOST-E-WEB-005" // payload too large
  | "ROOST-E-WEB-006" // cross-origin request rejected
  | "ROOST-E-WEB-007" // static asset not found / forbidden path
  | "ROOST-E-WEB-008" // server unavailable (shutting down)
  | "ROOST-E-WEB-009" // internal error (details withheld)
  | "ROOST-E-WEB-010" // request Host not in the loopback allow-list
  | "ROOST-E-SANDBOX-001" // scenario not found / scenario tools unavailable
  | "ROOST-E-SANDBOX-002" // headless malformed or unknown command
  | "ROOST-E-SANDBOX-003" // sandbox startup / data dir failure
  | "ROOST-E-SANDBOX-004"; // scenario execution failure

const STATUS_BY_CODE: Record<UiWebErrorCode, number> = {
  "ROOST-E-WEB-001": 404,
  "ROOST-E-WEB-002": 405,
  "ROOST-E-WEB-003": 400,
  "ROOST-E-WEB-004": 415,
  "ROOST-E-WEB-005": 413,
  "ROOST-E-WEB-006": 403,
  "ROOST-E-WEB-007": 404,
  "ROOST-E-WEB-008": 503,
  "ROOST-E-WEB-009": 500,
  "ROOST-E-WEB-010": 403,
  "ROOST-E-SANDBOX-001": 404,
  "ROOST-E-SANDBOX-002": 400,
  "ROOST-E-SANDBOX-003": 500,
  "ROOST-E-SANDBOX-004": 500,
};

export class UiWebError extends Error {
  readonly code: UiWebErrorCode;
  readonly statusCode: number;

  constructor(code: UiWebErrorCode, message: string) {
    super(message);
    this.name = "UiWebError";
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}

export function isUiWebError(error: unknown): error is UiWebError {
  return error instanceof UiWebError;
}

export function errorBody(error: unknown): { ok: false; error: { code: string; message: string } } {
  if (isUiWebError(error)) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
  return { ok: false, error: { code: "ROOST-E-WEB-009", message: "internal server error" } };
}

export function routeNotFound(path: string): UiWebError {
  return new UiWebError("ROOST-E-WEB-001", `not found: ${path}`);
}

export function methodNotAllowed(method: string, path: string): UiWebError {
  return new UiWebError("ROOST-E-WEB-002", `method ${method} is not allowed for ${path}`);
}
