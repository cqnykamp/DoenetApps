import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import express from "express";
import bodyParser from "body-parser";
import { AddressInfo } from "node:net";
import { Server } from "node:http";
import { formatErrorLine } from "./logError";
import { expressErrorHandler } from "./expressErrorHandler";

describe("formatErrorLine", () => {
  test("writes the whole error, cause included, on one line", () => {
    const cause = Object.assign(new Error("connection lost"), {
      code: "ECONNRESET",
    });
    const line = formatErrorLine("route", new Error("query failed", { cause }));

    expect(line).not.toContain("\n");
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      type: "error",
      context: "route",
      error: {
        name: "Error",
        message: "query failed",
        cause: { message: "connection lost", code: "ECONNRESET" },
      },
    });
    expect(parsed.error.stack).toContain("logError.test.ts");
  });

  test("describes thrown values that are not errors", () => {
    expect(JSON.parse(formatErrorLine("x", "plain string")).error).toEqual({
      value: "plain string",
    });
    expect(JSON.parse(formatErrorLine("x", { a: 1 })).error).toEqual({
      value: '{"a":1}',
    });
    expect(JSON.parse(formatErrorLine("x", undefined)).error).toEqual({
      value: "undefined",
    });
  });

  test("survives extra fields JSON cannot encode", () => {
    const parsed = JSON.parse(
      formatErrorLine("x", new Error("boom"), { extra: { n: 1n } }),
    );
    expect(parsed.extra).toBe("<unserializable>");
    expect(parsed.error.message).toBe("boom");
  });

  test("stops following a cause cycle", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(() => formatErrorLine("x", a)).not.toThrow();
  });
});

describe("expressErrorHandler", () => {
  let server: Server;
  let baseUrl: string;
  const logged: string[] = [];
  const spy = vi.spyOn(console, "error");

  beforeAll(async () => {
    spy.mockImplementation((line: string) => {
      logged.push(line);
    });
    const app = express();
    app.use(bodyParser.json());
    app.get("/api/thing/:id", (_req, _res, next) => {
      next(new Error("broken"));
    });
    app.post("/api/echo", (req, res) => {
      res.json(req.body);
    });
    app.use(expressErrorHandler);
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    logged.length = 0;
  });

  afterAll(async () => {
    spy.mockRestore();
    await new Promise((resolve) => server.close(resolve));
  });

  test("logs a server error as one line and answers with JSON", async () => {
    const res = await fetch(`${baseUrl}/api/thing/123`);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Server Error" });
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0])).toMatchObject({
      type: "error",
      context: "express",
      method: "GET",
      route: "/api/thing/:id",
      error: { message: "broken" },
    });
  });

  test("answers a client error with its status and does not log it", async () => {
    const res = await fetch(`${baseUrl}/api/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
    expect(logged).toHaveLength(0);
  });
});
