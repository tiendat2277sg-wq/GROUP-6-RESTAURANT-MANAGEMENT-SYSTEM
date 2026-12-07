/** Throwable HTTP error: the central error handler turns it into { success:false, code, message }. */
export class AppError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code || `HTTP_${status}`;
  }
}

/** Wrap an async route so rejected promises reach the error handler instead of hanging the request. */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Maps any thrown value to { status, body } for the final Express error handler. */
export function toErrorResponse(error) {
  if (error instanceof SyntaxError && "body" in error) {
    return { status: 400, body: { success: false, code: "INVALID_JSON", message: "Invalid JSON request body." } };
  }
  const status = Number(error?.status || error?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    // body-parser errors (413 payload too large, 415, …) and AppError carry a safe message.
    const exposed = error instanceof AppError || error?.expose === true;
    return {
      status,
      body: { success: false, code: error.code || `HTTP_${status}`, message: exposed ? error.message : "Request could not be processed." },
    };
  }
  return { status: 500, body: { success: false, code: "INTERNAL_ERROR", message: "Internal server error" } };
}
