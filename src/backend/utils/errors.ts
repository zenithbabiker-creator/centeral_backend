export type ErrorCode =
  | 'AUTH_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'FORBIDDEN'
  | 'EMPLOYEE_INACTIVE'
  | 'DEVICE_REVOKED'
  | 'DEVICE_MISMATCH'
  | 'UNSUPPORTED_SYNC_CAPABILITY'
  | 'INVALID_RECORD'
  | 'INVALID_COORDINATES'
  | 'INVALID_TIMESTAMP'
  | 'RECORD_ID_CONFLICT'
  | 'INVALID_BATCH'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_REQUEST'
  | 'SESSION_INVALID'
  | 'SESSION_NOT_OWNED'
  | 'SESSION_CONFLICT'
  | 'EMPLOYEE_CODE_EXISTS'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'UNKNOWN_ENDPOINT'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: unknown;

  constructor(statusCode: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorResponse(err: AppError): {
  error: string;
  code: ErrorCode;
  details?: unknown;
} {
  const payload: { error: string; code: ErrorCode; details?: unknown } = {
    error: err.message,
    code: err.code,
  };
  if (err.details !== undefined) {
    payload.details = err.details;
  }
  return payload;
}
