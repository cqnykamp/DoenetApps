import type { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { logError } from "./logError";

/**
 * Express's final error handler, for errors passed to `next(err)` (the auth
 * callbacks, body-parser) or thrown by synchronous middleware.
 *
 * It replaces Express's built-in one, which prints the stack over many log
 * lines and answers with an HTML page. This logs server errors as a single
 * `"type": "error"` line (see `logError`) and answers with JSON, like the API's
 * other errors. Client errors that carry their own 4xx status, such as
 * body-parser's 400 for malformed JSON or 413 for an oversized body, are
 * answered with that status and not logged: they are not bugs here.
 */
export function expressErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const status = errorStatus(err);

  if (status >= 500) {
    logError("express", err, { req });
  }

  if (res.headersSent) {
    // Too late to send a response; Express's own handler closes the connection.
    next(err);
    return;
  }

  if (status >= 500) {
    res
      .status(StatusCodes.INTERNAL_SERVER_ERROR)
      .json({ error: "Internal Server Error" });
  } else {
    // A 4xx error from http-errors (body-parser) marks its message as safe to
    // show with `expose`.
    const expose = (err as { expose?: unknown }).expose === true;
    res.status(status).json({
      error: expose && err instanceof Error ? err.message : "Invalid request",
    });
  }
}

/** The 4xx status an error carries (http-errors style), else 500. */
function errorStatus(err: unknown) {
  if (typeof err === "object" && err !== null) {
    const { status, statusCode } = err as {
      status?: unknown;
      statusCode?: unknown;
    };
    const value = typeof status === "number" ? status : statusCode;
    if (typeof value === "number" && value >= 400 && value < 500) {
      return value;
    }
  }
  return 500;
}
