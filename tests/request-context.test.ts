/**
 * Request-context + logger enrichment tests (Task 5.1 / design §4.1): the
 * AsyncLocalStorage record, its log-field projection, and the automatic
 * `requestId` / `keyLabel` merge on request-scoped log lines.
 */
import { describe, expect, test } from "bun:test";
import { authenticateInbound } from "../src/auth/inbound.ts";
import type { InboundKeyEntry } from "../src/config.ts";
import { logger } from "../src/logging/logger.ts";
import {
  currentRequestContext,
  type RequestServingInfo,
  requestContext,
  requestContextLogFields,
  servingKeyToken,
  updateRequestContext,
} from "../src/logging/request-context.ts";

function capture(fn: () => void | Promise<void>): Promise<{
  stdout: string[];
  stderr: string[];
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => {
    stdout.push(a.join(" "));
  };
  console.warn = (...a: unknown[]) => {
    stderr.push(a.join(" "));
  };
  console.error = (...a: unknown[]) => {
    stderr.push(a.join(" "));
  };
  const restore = () => {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then(
        () => {
          restore();
          return { stdout, stderr };
        },
        (err: unknown) => {
          restore();
          throw err;
        },
      );
    }
    restore();
    return Promise.resolve({ stdout, stderr });
  } catch (err) {
    restore();
    return Promise.reject(err);
  }
}

function parse(line: string | undefined): Record<string, unknown> {
  expect(line).toBeDefined();
  return JSON.parse(line as string) as Record<string, unknown>;
}

describe("requestContext store", () => {
  test("is undefined outside a request scope and updateRequestContext is a no-op", () => {
    expect(currentRequestContext()).toBeUndefined();
    expect(requestContextLogFields()).toEqual({});
    expect(() =>
      updateRequestContext({ requestId: "ignored", callerKeyLabel: "ignored" }),
    ).not.toThrow();
    expect(currentRequestContext()).toBeUndefined();
  });

  test("returns the live record inside run and updateRequestContext merges fields", () => {
    const record: RequestServingInfo = { requestId: "req-1" };
    requestContext.run(record, () => {
      expect(currentRequestContext()).toBe(record);
      updateRequestContext({ requestedModel: "zai.anthropic.global.glm-5.3", attempts: 2 });
      expect(record.requestedModel).toBe("zai.anthropic.global.glm-5.3");
      expect(record.attempts).toBe(2);
    });
  });

  test("servingKeyToken formats provider/label and omits absent or empty labels", () => {
    expect(servingKeyToken("zai", "primary")).toBe("zai/primary");
    expect(servingKeyToken("zai", undefined)).toBe("zai");
    expect(servingKeyToken("zai", "")).toBe("zai");
  });
});

describe("requestContextLogFields", () => {
  test("projects requestId and callerKeyLabel (as keyLabel) when present", () => {
    requestContext.run({ requestId: "req-42", callerKeyLabel: "compliance" }, () => {
      expect(requestContextLogFields()).toEqual({ requestId: "req-42", keyLabel: "compliance" });
    });
  });

  test("omits requestId when unset and keyLabel when callerKeyLabel is absent or empty", () => {
    requestContext.run({}, () => {
      expect(requestContextLogFields()).toEqual({});
    });
    requestContext.run({ requestId: "req-2" }, () => {
      expect(requestContextLogFields()).toEqual({ requestId: "req-2" });
    });
    requestContext.run({ requestId: "req-3", callerKeyLabel: "" }, () => {
      expect(requestContextLogFields()).toEqual({ requestId: "req-3" });
    });
  });
});

describe("logger request-scoped enrichment", () => {
  test("merges requestId + keyLabel inside requestContext.run", async () => {
    const out = await capture(() => {
      requestContext.run({ requestId: "req-1", callerKeyLabel: "compliance" }, () => {
        logger.info("request completed", { status: 200 });
      });
    });
    expect(out.stdout).toHaveLength(1);
    const record = parse(out.stdout[0]);
    expect(record.msg).toBe("request completed");
    expect(record.requestId).toBe("req-1");
    expect(record.keyLabel).toBe("compliance");
    expect(record.status).toBe(200);
  });

  test("enrichment applies to warn/error lines emitted to stderr too", async () => {
    const out = await capture(() => {
      requestContext.run({ requestId: "req-warn", callerKeyLabel: "worker-1" }, () => {
        logger.warn("request error", { status: 400 });
        logger.error("request error", { status: 500 });
      });
    });
    expect(out.stdout).toHaveLength(0);
    expect(out.stderr).toHaveLength(2);
    const warn = parse(out.stderr[0]);
    const err = parse(out.stderr[1]);
    expect(warn.level).toBe("warn");
    expect(warn.requestId).toBe("req-warn");
    expect(warn.keyLabel).toBe("worker-1");
    expect(err.level).toBe("error");
    expect(err.requestId).toBe("req-warn");
    expect(err.keyLabel).toBe("worker-1");
  });

  test("explicit fields override the context defaults", async () => {
    const out = await capture(() => {
      requestContext.run({ requestId: "ctx-id", callerKeyLabel: "ctx-caller" }, () => {
        logger.info("override", { requestId: "explicit-id", keyLabel: "explicit-label" });
      });
    });
    const record = parse(out.stdout[0]);
    expect(record.requestId).toBe("explicit-id");
    expect(record.keyLabel).toBe("explicit-label");
  });

  test("no auto keyLabel when callerKeyLabel is absent or empty (requestId still merged)", async () => {
    const out = await capture(() => {
      requestContext.run({ requestId: "req-no-label" }, () => {
        logger.info("no label");
      });
      requestContext.run({ requestId: "req-empty-label", callerKeyLabel: "" }, () => {
        logger.info("empty label");
      });
    });
    const first = parse(out.stdout[0]);
    const second = parse(out.stdout[1]);
    expect(first.requestId).toBe("req-no-label");
    expect("keyLabel" in first).toBe(false);
    expect(second.requestId).toBe("req-empty-label");
    expect("keyLabel" in second).toBe(false);
  });

  test("lines outside request scope have no automatic requestId/keyLabel", async () => {
    const out = await capture(() => {
      logger.info("outside line", { requestId: "explicit-outside" });
    });
    const record = parse(out.stdout[0]);
    expect(record.requestId).toBe("explicit-outside");
    expect("keyLabel" in record).toBe(false);
  });

  test("enrichment survives an await inside requestContext.run", async () => {
    const out = await capture(async () => {
      await requestContext.run({ requestId: "req-async", callerKeyLabel: "worker-2" }, async () => {
        await Promise.resolve();
        logger.info("after await");
      });
    });
    const record = parse(out.stdout[0]);
    expect(record.requestId).toBe("req-async");
    expect(record.keyLabel).toBe("worker-2");
  });

  test("auth-failure lines are enriched with requestId only and never leak the presented secret", async () => {
    const PRESENTED_SECRET = "ccpp-presented-secret-SENTINEL-do-not-log";
    const STORED_SECRET = "ccpp-stored-key-SENTINEL-do-not-log";
    const keys: InboundKeyEntry[] = [
      { label: "compliance", secret: { kind: "literal", value: STORED_SECRET } },
    ];
    const out = await capture(() => {
      requestContext.run({ requestId: "req-auth" }, () => {
        expect(() =>
          authenticateInbound(
            new Request("http://localhost/", {
              headers: { authorization: `Bearer ${PRESENTED_SECRET}` },
            }).headers,
            keys,
          ),
        ).toThrow();
      });
    });
    expect(out.stderr).toHaveLength(1);
    const line = out.stderr[0] as string;
    const record = parse(line);
    expect(record.msg).toBe("auth failure");
    expect(record.reason).toBe("invalid_credential");
    expect(record.requestId).toBe("req-auth");
    expect("keyLabel" in record).toBe(false);
    expect(line).not.toContain(PRESENTED_SECRET);
    expect(line).not.toContain(STORED_SECRET);
  });
});
