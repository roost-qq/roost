// SPDX-License-Identifier: MPL-2.0
/**
 * Structured runtime error codes and error class. Messages never contain
 * credential values.
 */

export type RuntimeErrorCode =
  | "ROOST-E-RUNTIME-001"
  | "ROOST-E-RUNTIME-002"
  | "ROOST-E-RUNTIME-003";

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;

  constructor(code: RuntimeErrorCode, message: string) {
    super(message);
    this.name = "RuntimeError";
    this.code = code;
  }
}

export function isRuntimeError(error: unknown): error is RuntimeError {
  return error instanceof RuntimeError;
}
