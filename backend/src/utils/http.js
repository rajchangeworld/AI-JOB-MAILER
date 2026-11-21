/** Error with an HTTP status. Rendered by middleware/error.js as { message, details? }. */
export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }

  static badRequest(message, details) {
    return new ApiError(400, message, details);
  }

  /** 400 with field errors, e.g. { email: 'Invalid email' } */
  static fields(details, message = 'Please fix the highlighted fields') {
    return new ApiError(400, message, details);
  }

  static unauthorized(code, message = 'Please log in again') {
    return new ApiError(401, message, { code });
  }

  static notFound(message = 'Not found') {
    return new ApiError(404, message);
  }

  static conflict(message) {
    return new ApiError(409, message);
  }
}

/** Forwards rejected promises to the error handler (Express 5 does this too; kept for clarity). */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
