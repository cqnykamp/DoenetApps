import type { Request } from "express";
import { routePattern } from "../perf";

/**
 * Write an error to the log as one JSON line with `"type": "error"`.
 *
 * `console.error(e)` prints a stack trace over many lines, and the ECS log
 * driver stores each line as its own CloudWatch event, so a trace gets split
 * and interleaved with other requests' output. One JSON line keeps the whole
 * error (stack and `cause` chain included) in a single event, which
 * `infra/scripts/alarm-logs.sh` and Logs Insights (`filter type = 'error'`)
 * can pull out whole.
 *
 * - `context`: a short label for where the error was caught, e.g. `"route"`.
 * - `req`: the request being handled, if any. Adds its method and matched
 *   route (the pattern, e.g. `/api/content/:contentId`, so no IDs), which
 *   match the request's `perf.request` line.
 * - `extra`: any other fields to include.
 */
export function logError(
  context: string,
  error: unknown,
  { req, extra }: { req?: Request; extra?: Record<string, unknown> } = {},
) {
  console.error(formatErrorLine(context, error, { req, extra }));
}

export function formatErrorLine(
  context: string,
  error: unknown,
  { req, extra }: { req?: Request; extra?: Record<string, unknown> } = {},
) {
  const base = {
    type: "error",
    context,
    ...(req ? { method: req.method, route: routePattern(req) } : {}),
    sha: process.env.GIT_SHA || null,
  };
  const described = describeError(error);
  try {
    // `type` is set again after `extra` so no extra field can replace it; it
    // keeps its place as the first key.
    return JSON.stringify({
      ...base,
      ...extra,
      type: "error",
      error: described,
    });
  } catch {
    // `extra` held something JSON can't encode (a BigInt, a cycle). Losing
    // `extra` beats losing the error.
    return JSON.stringify({
      ...base,
      extra: "<unserializable>",
      error: described,
    });
  }
}

const MAX_CAUSE_DEPTH = 5;

type ErrorDescription = {
  name?: string;
  message?: string;
  code?: string | number;
  stack?: string;
  cause?: ErrorDescription;
  value?: string;
};

function describeError(error: unknown, depth = 0): ErrorDescription {
  if (!(error instanceof Error)) {
    return { value: stringify(error) };
  }
  const description: ErrorDescription = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  // Prisma and Node system errors carry a code such as `P2002` or `ECONNRESET`.
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") {
    description.code = code;
  }
  if (error.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    description.cause = describeError(error.cause, depth + 1);
  }
  return description;
}

function stringify(value: unknown) {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
