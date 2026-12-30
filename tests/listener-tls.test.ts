/**
 * Listener split + TLS (Task 2.4, design §1.5): the `startListeners` seam
 * (injected serve fake + real Bun.serve), the loopback admin-without-TLS rule,
 * the hot-reload listener-topology warning, and an HTTPS subprocess smoke test.
 *
 * TLS material is generated at test runtime by tests/helpers/tls-fixture.ts —
 * no private-key fixture is committed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config.ts";
import {
  buildRuntime,
  installShutdownHandlers,
  listenerTopologyKey,
  performConfigReload,
  type Runtime,
  type ServeFn,
  type ServeOptions,
  type StartedListeners,
  startListeners,
} from "../src/server.ts";
import { createTlsFixture, type TlsFixture } from "./helpers/tls-fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const KEY = "ccpp-listener-test-key";

let tempLogDir: string;

beforeEach(() => {
  tempLogDir = mkdtempSync(join(tmpdir(), "ccpp-listener-logs-"));
});
afterEach(() => {
  rmSync(tempLogDir, { recursive: true, force: true });
});

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [{ label: "client", key: KEY }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {},
    logging: { enabled: false, dir: tempLogDir, systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: false },
    ...overrides,
  };
}

function withAdmin(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    port: 8788,
    keys: [{ label: "owner", key: "admin-key" }],
    ...extra,
  };
}

interface FakeServe {
  readonly calls: ServeOptions[];
  readonly stopped: Array<boolean | undefined>;
  readonly serve: ServeFn;
}

function fakeServe(): FakeServe {
  const calls: ServeOptions[] = [];
  const stopped: Array<boolean | undefined> = [];
  const serve: ServeFn = (opts) => {
    calls.push(opts);
    return {
      hostname: opts.hostname,
      port: opts.port,
      stop: (closeActive?: boolean) => {
        stopped.push(closeActive);
      },
    };
  };
  return { calls, stopped, serve };
}

function warnMessages(spy: ReturnType<typeof spyOn<Console, "warn">>): string[] {
  return spy.mock.calls.map((args) =>
    args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "),
  );
}

const inferenceHandler = (): Response => new Response("inference");
const adminHandler = (): Response => new Response("admin");

/** An OS-assigned free loopback port (probe server stopped immediately). */
function freeLoopbackPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("Bun.serve did not report a port");
  return port;
}

/** Distinct OS-assigned free loopback ports (probes held open together). */
function freeLoopbackPorts(count: number): number[] {
  const probes = Array.from({ length: count }, () =>
    Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) }),
  );
  const ports = probes.map((probe) => probe.port);
  for (const probe of probes) probe.stop(true);
  return ports.map((port) => {
    if (port === undefined) throw new Error("Bun.serve did not report a port");
    return port;
  });
}

describe("startListeners: inference + admin binding", () => {
  let fx: TlsFixture;

  beforeEach(() => {
    fx = createTlsFixture();
  });
  afterEach(() => {
    fx.cleanup();
  });

  test("without admin config only the inference listener starts (no TLS -> HTTP warning)", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8787 } }));
      const started = startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: {},
        serve: fake.serve,
      });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.hostname).toBe("127.0.0.1");
      expect(fake.calls[0]?.port).toBe(8787);
      expect(fake.calls[0]?.fetch).toBe(inferenceHandler);
      expect(fake.calls[0]?.tls).toBeUndefined();
      expect(started.admin).toBeUndefined();
      expect(started.inference).toBeDefined();
      // The inference listener without TLS stays HTTP but logs a warning.
      expect(warnMessages(warn).some((m) => m.includes("inference listener without TLS"))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("env PORT/HOST override config; config PORT/HOST are the fallback", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8787 } }));
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { PORT: "9100", HOST: "10.0.0.5" },
        serve: fake.serve,
      });
      expect(fake.calls[0]?.hostname).toBe("10.0.0.5");
      expect(fake.calls[0]?.port).toBe(9100);
    } finally {
      warn.mockRestore();
    }
  });

  test("config server.host 0.0.0.0 without HOST downgrades to loopback with a warning", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ server: { host: "0.0.0.0", port: 8787 } }));
      startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
      expect(fake.calls[0]?.hostname).toBe("127.0.0.1");
      expect(
        warnMessages(warn).some((m) => m.includes("config.server.host is 0.0.0.0 but HOST")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("inference TLS comes from loadTlsMaterial and is passed to Bun.serve", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({
          server: {
            host: "127.0.0.1",
            port: 8787,
            tls: { certFile: fx.certFile, keyFile: fx.keyFile },
          },
        }),
      );
      startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
      const tls = fake.calls[0]?.tls;
      expect(tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      expect(tls?.key).toBe(readFileSync(fx.keyFile, "utf8").replace(/[\r\n]+$/, ""));
      expect(warnMessages(warn).some((m) => m.includes("inference listener without TLS"))).toBe(
        false,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("admin listener starts with config admin.host/port and the admin handler", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({
          admin: withAdmin({ port: 8899, host: "127.0.0.1" }),
        }),
      );
      const started = startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: {},
        serve: fake.serve,
      });
      expect(fake.calls).toHaveLength(2);
      const adminCall = fake.calls[1];
      expect(adminCall?.hostname).toBe("127.0.0.1");
      expect(adminCall?.port).toBe(8899);
      expect(adminCall?.fetch).toBe(adminHandler);
      expect(adminCall?.tls).toBeUndefined();
      expect(started.admin).toBeDefined();
      expect(
        warnMessages(warn).some((m) => m.includes("admin listener without TLS on loopback")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("ADMIN_PORT and ADMIN_HOST env overrides win over config admin host/port", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ admin: withAdmin({ port: 8899 }) }));
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { ADMIN_PORT: "9001", ADMIN_HOST: "::1" },
        serve: fake.serve,
      });
      expect(fake.calls[1]?.port).toBe(9001);
      expect(fake.calls[1]?.hostname).toBe("::1");
      // ::1 is loopback: allowed without TLS (with the loopback warning).
      expect(fake.calls[1]?.tls).toBeUndefined();
      expect(
        warnMessages(warn).some((m) => m.includes("admin listener without TLS on loopback")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("admin without TLS on a non-loopback host downgrades to 127.0.0.1 with a warning", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ admin: withAdmin({ host: "192.168.1.50" }) }));
      startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
      expect(fake.calls[1]?.hostname).toBe("127.0.0.1");
      expect(fake.calls[1]?.tls).toBeUndefined();
      const msgs = warnMessages(warn);
      expect(
        msgs.some((m) => m.includes("admin listener without TLS") && m.includes("127.0.0.1")),
      ).toBe(true);
      expect(msgs.some((m) => m.includes("admin listener without TLS on loopback"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("config server.host 0.0.0.0 with admin and no ADMIN_HOST warns and binds admin loopback", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({ server: { host: "0.0.0.0", port: 8787 }, admin: withAdmin() }),
      );
      startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
      expect(fake.calls[1]?.hostname).toBe("127.0.0.1");
      expect(
        warnMessages(warn).some((m) =>
          m.includes("config.admin.host resolves to 0.0.0.0 but ADMIN_HOST"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("admin without TLS downgrades when ADMIN_HOST is non-loopback (0.0.0.0)", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(rawConfig({ admin: withAdmin() }));
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { ADMIN_HOST: "0.0.0.0" },
        serve: fake.serve,
      });
      expect(fake.calls[1]?.hostname).toBe("127.0.0.1");
    } finally {
      warn.mockRestore();
    }
  });

  test("admin TLS inherits server.tls and allows a non-loopback bind", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({
          server: {
            host: "127.0.0.1",
            port: 8787,
            tls: { certFile: fx.certFile, keyFile: fx.keyFile },
          },
          admin: withAdmin({ host: "192.168.1.50" }),
        }),
      );
      startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
      const adminCall = fake.calls[1];
      expect(adminCall?.hostname).toBe("192.168.1.50");
      expect(adminCall?.tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      expect(adminCall?.tls?.key).toBe(readFileSync(fx.keyFile, "utf8").replace(/[\r\n]+$/, ""));
      expect(warnMessages(warn).some((m) => m.includes("admin listener without TLS"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("admin.tls overrides an inherited server.tls", () => {
    const serverFx = createTlsFixture();
    try {
      const fake = fakeServe();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const config = validateConfig(
          rawConfig({
            server: {
              host: "127.0.0.1",
              port: 8787,
              tls: { certFile: serverFx.certFile, keyFile: serverFx.keyFile },
            },
            admin: withAdmin({
              host: "127.0.0.1",
              tls: { certFile: fx.certFile, keyFile: fx.keyFile },
            }),
          }),
        );
        startListeners({ config, inferenceHandler, adminHandler, env: {}, serve: fake.serve });
        expect(fake.calls[0]?.tls?.cert).toBe(readFileSync(serverFx.certFile, "utf8"));
        expect(fake.calls[1]?.tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      } finally {
        warn.mockRestore();
      }
    } finally {
      serverFx.cleanup();
    }
  });

  test("invalid ADMIN_PORT / PORT env values throw actionable errors", () => {
    const fake = fakeServe();
    const config = validateConfig(rawConfig({ admin: withAdmin() }));
    expect(() =>
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { ADMIN_PORT: "nope" },
        serve: fake.serve,
      }),
    ).toThrow(/Invalid ADMIN_PORT env value "nope"/);
    expect(() =>
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { PORT: "99999" },
        serve: fake.serve,
      }),
    ).toThrow(/Invalid PORT env value "99999"/);
    expect(fake.calls).toHaveLength(0);
  });

  test("dual mode: HTTP inference on server.port + HTTPS inference on tlsPort + HTTPS admin", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({
          server: {
            host: "127.0.0.1",
            port: 8787,
            tlsPort: 8789,
            tls: { certFile: fx.certFile, keyFile: fx.keyFile },
          },
          admin: withAdmin({ host: "192.168.1.50", port: 8788 }),
        }),
      );
      const started = startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: {},
        serve: fake.serve,
      });
      expect(fake.calls).toHaveLength(3);
      expect(fake.calls[0]?.hostname).toBe("127.0.0.1");
      expect(fake.calls[0]?.port).toBe(8787);
      expect(fake.calls[0]?.fetch).toBe(inferenceHandler);
      expect(fake.calls[0]?.tls).toBeUndefined();
      expect(fake.calls[1]?.hostname).toBe("127.0.0.1");
      expect(fake.calls[1]?.port).toBe(8789);
      expect(fake.calls[1]?.fetch).toBe(inferenceHandler);
      expect(fake.calls[1]?.tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      expect(fake.calls[1]?.tls?.key).toBe(
        readFileSync(fx.keyFile, "utf8").replace(/[\r\n]+$/, ""),
      );
      expect(fake.calls[2]?.hostname).toBe("192.168.1.50");
      expect(fake.calls[2]?.port).toBe(8788);
      expect(fake.calls[2]?.fetch).toBe(adminHandler);
      expect(fake.calls[2]?.tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      expect(started.inference.port).toBe(8787);
      expect(started.inferenceTls?.port).toBe(8789);
      expect(started.admin?.port).toBe(8788);
      const msgs = warnMessages(warn);
      expect(
        msgs.some((m) => m.includes("plain HTTP inference listener enabled on 127.0.0.1:8787")),
      ).toBe(true);
      expect(msgs.some((m) => m.includes("inference listener without TLS"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("dual mode on a non-loopback host warns about LAN plaintext and points TLS clients at tlsPort", () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = validateConfig(
        rawConfig({
          server: {
            host: "127.0.0.1",
            port: 8787,
            tlsPort: 8789,
            tls: { certFile: fx.certFile, keyFile: fx.keyFile },
          },
        }),
      );
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { HOST: "192.168.1.90" },
        serve: fake.serve,
      });
      expect(fake.calls[0]?.hostname).toBe("192.168.1.90");
      expect(fake.calls[0]?.tls).toBeUndefined();
      expect(fake.calls[1]?.hostname).toBe("192.168.1.90");
      expect(fake.calls[1]?.tls?.cert).toBe(readFileSync(fx.certFile, "utf8"));
      const msgs = warnMessages(warn);
      expect(
        msgs.some((m) => m.includes("plain HTTP inference listener enabled on 192.168.1.90:8787")),
      ).toBe(true);
      expect(msgs.some((m) => m.includes("LAN plaintext"))).toBe(true);
      expect(msgs.some((m) => m.includes("https://192.168.1.90:8789"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("dual mode rejects an env PORT / ADMIN_PORT colliding with tlsPort before serving", () => {
    const fake = fakeServe();
    const config = validateConfig(
      rawConfig({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tlsPort: 8789,
          tls: { certFile: fx.certFile, keyFile: fx.keyFile },
        },
        admin: withAdmin({ port: 8788 }),
      }),
    );
    expect(() =>
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { PORT: "8789" },
        serve: fake.serve,
      }),
    ).toThrow(/tlsPort 8789 conflicts with the inference port 8789/);
    expect(() =>
      startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: { ADMIN_PORT: "8789" },
        serve: fake.serve,
      }),
    ).toThrow(/tlsPort 8789 conflicts with the admin port 8789/);
    expect(fake.calls).toHaveLength(0);
  });

  test("real Bun.serve dual mode answers /api/hello on HTTP inference and HTTPS inference listeners", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const [httpPort, tlsPort, adminPort] = freeLoopbackPorts(3) as [number, number, number];
    const config = validateConfig(
      rawConfig({
        server: {
          host: "127.0.0.1",
          port: httpPort,
          tlsPort,
          tls: { certFile: fx.certFile, keyFile: fx.keyFile },
        },
        admin: withAdmin({ host: "127.0.0.1", port: adminPort }),
      }),
    );
    const started: StartedListeners = startListeners({
      config,
      inferenceHandler: () => new Response("inference"),
      adminHandler: () => new Response("admin"),
      env: {},
    });
    try {
      expect(started.inference.port).toBe(httpPort);
      expect(started.inferenceTls?.port).toBe(tlsPort);
      const plain = await fetch(`http://127.0.0.1:${httpPort}/api/hello`);
      expect(plain.status).toBe(200);
      expect(await plain.text()).toBe("inference");
      const secure = await fetch(`https://127.0.0.1:${tlsPort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(secure.status).toBe(200);
      expect(await secure.text()).toBe("inference");
      const admin = await fetch(`https://127.0.0.1:${adminPort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(admin.status).toBe(200);
      expect(await admin.text()).toBe("admin");
    } finally {
      await started.inference.stop(true);
      await started.inferenceTls?.stop(true);
      await started.admin?.stop(true);
      warn.mockRestore();
    }
  });

  test("real Bun.serve binds both listeners over HTTPS and answers /api/hello", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const config = validateConfig(
      rawConfig({
        server: {
          host: "127.0.0.1",
          port: freeLoopbackPort(),
          tls: { certFile: fx.certFile, keyFile: fx.keyFile },
        },
        admin: withAdmin({ host: "127.0.0.1", port: freeLoopbackPort() }),
      }),
    );
    const started: StartedListeners = startListeners({
      config,
      inferenceHandler: () => new Response("inference"),
      adminHandler: () => new Response("admin"),
      env: {},
    });
    try {
      const infUrl = `https://127.0.0.1:${started.inference.port}/api/hello`;
      const infRes = await fetch(infUrl, { tls: { rejectUnauthorized: false } });
      expect(infRes.status).toBe(200);
      expect(await infRes.text()).toBe("inference");
      const adminUrl = `https://127.0.0.1:${started.admin?.port}/api/hello`;
      const adminRes = await fetch(adminUrl, { tls: { rejectUnauthorized: false } });
      expect(adminRes.status).toBe(200);
      expect(await adminRes.text()).toBe("admin");
    } finally {
      await started.inference.stop(true);
      await started.admin?.stop(true);
      warn.mockRestore();
    }
  });
});

describe("listenerTopologyKey + hot-reload topology warning", () => {
  test("captures server/admin host, port and TLS paths; ignores unrelated changes", () => {
    const base = validateConfig(rawConfig({ admin: withAdmin() }));
    expect(listenerTopologyKey(base)).toBe(listenerTopologyKey(base));
    // A logging-only change is not a topology change.
    const loggingChanged = validateConfig(
      rawConfig({ admin: withAdmin(), logging: { enabled: true, dir: tempLogDir } }),
    );
    expect(listenerTopologyKey(loggingChanged)).toBe(listenerTopologyKey(base));
    // Server host/port/TLS each change the key.
    expect(
      listenerTopologyKey(validateConfig(rawConfig({ server: { host: "10.0.0.1", port: 8787 } }))),
    ).not.toBe(listenerTopologyKey(validateConfig(rawConfig())));
    expect(
      listenerTopologyKey(validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8788 } }))),
    ).not.toBe(listenerTopologyKey(validateConfig(rawConfig())));
    expect(
      listenerTopologyKey(
        validateConfig(
          rawConfig({
            server: {
              host: "127.0.0.1",
              port: 8787,
              tls: { certFile: "/tmp/a.crt", keyFile: "/tmp/a.key" },
            },
          }),
        ),
      ),
    ).not.toBe(listenerTopologyKey(validateConfig(rawConfig())));
    // Admin presence, host, port and TLS paths each change the key.
    expect(listenerTopologyKey(base)).not.toBe(listenerTopologyKey(validateConfig(rawConfig())));
    expect(
      listenerTopologyKey(validateConfig(rawConfig({ admin: withAdmin({ host: "10.1.1.1" }) }))),
    ).not.toBe(
      listenerTopologyKey(validateConfig(rawConfig({ admin: withAdmin({ host: "10.1.1.2" }) }))),
    );
    expect(
      listenerTopologyKey(validateConfig(rawConfig({ admin: withAdmin({ port: 8899 }) }))),
    ).not.toBe(listenerTopologyKey(base));
    expect(
      listenerTopologyKey(
        validateConfig(
          rawConfig({
            admin: withAdmin({ tls: { certFile: "/tmp/b.crt", keyFile: "/tmp/b.key" } }),
          }),
        ),
      ),
    ).not.toBe(listenerTopologyKey(base));
  });

  test("tlsPort changes the topology key (adding/changing/removing dual mode)", () => {
    const tls = { certFile: "/tmp/a.crt", keyFile: "/tmp/a.key" };
    const single = validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8787, tls } }));
    const dual = validateConfig(
      rawConfig({ server: { host: "127.0.0.1", port: 8787, tls, tlsPort: 8789 } }),
    );
    const dualOther = validateConfig(
      rawConfig({ server: { host: "127.0.0.1", port: 8787, tls, tlsPort: 8790 } }),
    );
    expect(listenerTopologyKey(single)).not.toBe(listenerTopologyKey(dual));
    expect(listenerTopologyKey(dual)).not.toBe(listenerTopologyKey(dualOther));
    expect(listenerTopologyKey(dual)).toBe(listenerTopologyKey(dual));
  });

  test("env HOST/PORT/ADMIN_HOST/ADMIN_PORT overrides are evaluated consistently", () => {
    const a = validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8787 } }));
    const b = validateConfig(rawConfig({ server: { host: "127.0.0.1", port: 8788 } }));
    // With PORT set in the environment, a config port change is masked.
    expect(listenerTopologyKey(a, { PORT: "9000" })).toBe(listenerTopologyKey(b, { PORT: "9000" }));
    // Without the override, the config port change is visible.
    expect(listenerTopologyKey(a, {})).not.toBe(listenerTopologyKey(b, {}));
    // HOST override masks the config server.host change the same way.
    const c = validateConfig(rawConfig({ server: { host: "10.0.0.1", port: 8787 } }));
    expect(listenerTopologyKey(a, { HOST: "0.0.0.0" })).toBe(
      listenerTopologyKey(c, { HOST: "0.0.0.0" }),
    );
    expect(listenerTopologyKey(a, {})).not.toBe(listenerTopologyKey(c, {}));
    // ADMIN_PORT / ADMIN_HOST overrides mask the matching config admin changes.
    const adminA = validateConfig(rawConfig({ admin: withAdmin({ port: 8788 }) }));
    const adminB = validateConfig(rawConfig({ admin: withAdmin({ port: 8899 }) }));
    expect(listenerTopologyKey(adminA, { ADMIN_PORT: "9000" })).toBe(
      listenerTopologyKey(adminB, { ADMIN_PORT: "9000" }),
    );
    expect(listenerTopologyKey(adminA, {})).not.toBe(listenerTopologyKey(adminB, {}));
    const adminC = validateConfig(rawConfig({ admin: withAdmin({ host: "10.0.0.1" }) }));
    const adminD = validateConfig(rawConfig({ admin: withAdmin({ host: "10.0.0.2" }) }));
    expect(listenerTopologyKey(adminC, { ADMIN_HOST: "127.0.0.1" })).toBe(
      listenerTopologyKey(adminD, { ADMIN_HOST: "127.0.0.1" }),
    );
    expect(listenerTopologyKey(adminC, {})).not.toBe(listenerTopologyKey(adminD, {}));
  });

  test("reload changing listener topology logs restart-required after save; no second serve", async () => {
    const fake = fakeServe();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const config = validateConfig(rawConfig({ admin: withAdmin() }));
    const current = await buildRuntime(config);
    try {
      const started = startListeners({
        config,
        inferenceHandler,
        adminHandler,
        env: {},
        serve: fake.serve,
      });
      expect(fake.calls).toHaveLength(2); // inference + admin
      let saved = false;
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig({
          server: { host: "127.0.0.1", port: 9999 },
          admin: withAdmin(),
        }),
        save: async () => {
          saved = true;
        },
      });
      expect(saved).toBe(true);
      expect(
        warnMessages(warn).some((m) => m.includes("restart required for listener changes")),
      ).toBe(true);
      // Running listeners stay untouched: no additional serve calls.
      expect(fake.calls).toHaveLength(2);
      expect(started.inference).toBeDefined();
      result.runtime.catalogManager.stop();
    } finally {
      warn.mockRestore();
      await current.logStore.close();
    }
  });

  test("reload with unchanged topology does NOT log the restart warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const current = await buildRuntime(validateConfig(rawConfig({ admin: withAdmin() })));
    try {
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig({ admin: withAdmin() }),
        save: async () => {},
      });
      expect(
        warnMessages(warn).some((m) => m.includes("restart required for listener changes")),
      ).toBe(false);
      result.runtime.catalogManager.stop();
    } finally {
      warn.mockRestore();
      await current.logStore.close();
    }
  });

  test("reload masking the changed port with PORT env does not warn", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const current = await buildRuntime(validateConfig(rawConfig()));
    try {
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig({ server: { host: "127.0.0.1", port: 9999 } }),
        env: { PORT: "8787" },
        save: async () => {},
      });
      expect(
        warnMessages(warn).some((m) => m.includes("restart required for listener changes")),
      ).toBe(false);
      result.runtime.catalogManager.stop();
    } finally {
      warn.mockRestore();
      await current.logStore.close();
    }
  });

  test("a save failure never logs the restart warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const current = await buildRuntime(validateConfig(rawConfig()));
    try {
      await expect(
        performConfigReload({
          current,
          rawConfig: rawConfig({ server: { host: "127.0.0.1", port: 9999 } }),
          save: async () => {
            throw new Error("save failed");
          },
        }),
      ).rejects.toThrow("save failed");
      expect(
        warnMessages(warn).some((m) => m.includes("restart required for listener changes")),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      await current.logStore.close();
    }
  });
});

describe("shutdown wiring for both listeners", () => {
  test("installShutdownHandlers stops inference and admin listeners and closes the store", async () => {
    const order: string[] = [];
    const callbacks: Array<() => void> = [];
    const emitter = {
      on: (_event: string, cb: () => void) => {
        callbacks.push(cb);
      },
    };
    let exited = -1;
    const uninstall = installShutdownHandlers(
      {
        server: {
          stop: async () => {
            order.push("stop-inference");
          },
        },
        adminServer: {
          stop: async () => {
            order.push("stop-admin");
          },
        },
        logStore: {
          close: async () => {
            order.push("close");
          },
        } as unknown as Runtime["logStore"],
        exit: (code) => {
          exited = code;
          return undefined as never;
        },
      },
      emitter,
    );
    for (const cb of callbacks) cb();
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toContain("stop-inference");
    expect(order).toContain("stop-admin");
    expect(order).toContain("close");
    expect(order[order.length - 1]).toBe("close");
    expect(exited).toBe(0);
    uninstall();
  });

  test("installShutdownHandlers stops inference, inferenceTls and admin listeners", async () => {
    const order: string[] = [];
    const callbacks: Array<() => void> = [];
    const emitter = {
      on: (_event: string, cb: () => void) => {
        callbacks.push(cb);
      },
    };
    let exited = -1;
    const uninstall = installShutdownHandlers(
      {
        server: {
          stop: async () => {
            order.push("stop-inference");
          },
        },
        inferenceTlsServer: {
          stop: async () => {
            order.push("stop-inference-tls");
          },
        },
        adminServer: {
          stop: async () => {
            order.push("stop-admin");
          },
        },
        logStore: {
          close: async () => {
            order.push("close");
          },
        } as unknown as Runtime["logStore"],
        exit: (code) => {
          exited = code;
          return undefined as never;
        },
      },
      emitter,
    );
    for (const cb of callbacks) cb();
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toContain("stop-inference");
    expect(order).toContain("stop-inference-tls");
    expect(order).toContain("stop-admin");
    expect(order[order.length - 1]).toBe("close");
    expect(exited).toBe(0);
    uninstall();
  });
});

/* ==================================================================== *
 * Real subprocess HTTPS smoke test (Task 2.4, design §1.5).
 * ==================================================================== */

async function spawnTlsServer(
  files: Record<string, string>,
  env: Record<string, string>,
): Promise<{
  proc: ReturnType<typeof Bun.spawn>;
  stdout: () => string;
  stderr: () => string;
  waitFor: (marker: string, timeoutMs?: number) => Promise<string>;
  stop: () => Promise<number | null>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "ccpp-tls-subproc-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("BUN_COVERAGE")) childEnv[k] = v;
  }
  Object.assign(childEnv, env);
  childEnv.CONFIG_PATH = join(dir, "config.local.jsonc");

  const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "src/server.ts")], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let stdout = "";
  let stderr = "";
  const drainStderr = (async () => {
    const reader = proc.stderr.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stderr += decoder.decode(value, { stream: true });
    }
  })();
  const reader = proc.stdout.getReader();
  let doneReading = false;
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
    }
    doneReading = true;
  })();
  const waitFor = async (marker: string, timeoutMs = 25_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (stdout.includes(marker)) return stdout;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout waiting for ${marker}; stdout=${stdout} stderr=${stderr}`);
  };
  // Stop cleanly when the test is done.
  const stop = async (): Promise<number | null> => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000));
    const raced = await Promise.race([proc.exited, timeout]);
    if (raced === "timeout") {
      proc.kill("SIGKILL");
      await proc.exited;
    }
    if (!doneReading) await pump.catch(() => {});
    await drainStderr.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    return raced === "timeout" ? null : proc.exitCode;
  };
  return { proc, stdout: () => stdout, stderr: () => stderr, waitFor, stop };
}

describe("subprocess HTTPS smoke test", () => {
  let fx: TlsFixture;

  beforeEach(() => {
    fx = createTlsFixture();
  });
  afterEach(() => {
    fx.cleanup();
  });

  test("bun src/server.ts serves /api/hello over HTTPS on both listeners and stops cleanly", async () => {
    const inferencePort = freeLoopbackPort();
    const adminPort = freeLoopbackPort();
    const logDir = mkdtempSync(join(tmpdir(), "ccpp-tls-subproc-logs-"));
    const config = JSON.stringify({
      server: {
        host: "127.0.0.1",
        port: inferencePort,
        tls: { certFile: fx.certFile, keyFile: fx.keyFile },
      },
      inboundAuth: { keys: [{ label: "client", key: KEY }] },
      admin: {
        port: adminPort,
        host: "127.0.0.1",
        keys: [{ label: "owner", key: "subproc-admin-key" }],
      },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
      logging: { enabled: false, dir: logDir, systemDir: "system", sessionDir: "sessions" },
      chatPage: { enabled: false },
    });
    const started = await spawnTlsServer(
      { "config.local.jsonc": config },
      {
        PORT: String(inferencePort),
        ADMIN_PORT: String(adminPort),
        HOST: "127.0.0.1",
        ADMIN_HOST: "127.0.0.1",
      },
    );
    try {
      const out = await started.waitFor("listening on");
      expect(out).toContain(`https://127.0.0.1:${inferencePort}`);
      expect(out).not.toContain("admin listener without TLS");

      const health = await fetch(`https://127.0.0.1:${inferencePort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(health.status).toBe(200);
      const body = (await health.json()) as { status: string; version: string; commit: string };
      expect(body.status).toBe("ok");
      expect(typeof body.version).toBe("string");
      expect(typeof body.commit).toBe("string");

      const head = await fetch(`https://127.0.0.1:${inferencePort}/api/hello`, {
        method: "HEAD",
        tls: { rejectUnauthorized: false },
      });
      expect(head.status).toBe(204);

      const adminHealth = await fetch(`https://127.0.0.1:${adminPort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(adminHealth.status).toBe(200);
      const adminBody = (await adminHealth.json()) as { status: string };
      expect(adminBody.status).toBe("ok");

      const adminStatus = await fetch(`https://127.0.0.1:${adminPort}/status.json`, {
        headers: { authorization: "Bearer subproc-admin-key" },
        tls: { rejectUnauthorized: false },
      });
      expect(adminStatus.status).toBe(200);
    } finally {
      const exitCode = await started.stop();
      rmSync(logDir, { recursive: true, force: true });
      expect(exitCode).toBe(0);
      expect(started.stderr()).not.toContain("fatal startup error");
    }
  });

  test("dual mode serves plain HTTP inference on server.port and HTTPS inference on tlsPort", async () => {
    const [httpPort, tlsPort, adminPort] = freeLoopbackPorts(3) as [number, number, number];
    const logDir = mkdtempSync(join(tmpdir(), "ccpp-dual-subproc-logs-"));
    const config = JSON.stringify({
      server: {
        host: "127.0.0.1",
        port: httpPort,
        tlsPort,
        tls: { certFile: fx.certFile, keyFile: fx.keyFile },
      },
      inboundAuth: { keys: [{ label: "client", key: KEY }] },
      admin: {
        port: adminPort,
        host: "127.0.0.1",
        keys: [{ label: "owner", key: "subproc-admin-key" }],
      },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
      logging: { enabled: false, dir: logDir, systemDir: "system", sessionDir: "sessions" },
      chatPage: { enabled: false },
    });
    const started = await spawnTlsServer(
      { "config.local.jsonc": config },
      {
        PORT: String(httpPort),
        ADMIN_PORT: String(adminPort),
        HOST: "127.0.0.1",
        ADMIN_HOST: "127.0.0.1",
      },
    );
    try {
      const out = await started.waitFor("listening on");
      expect(out).toContain(`http://127.0.0.1:${httpPort}`);
      expect(out).toContain(`https://127.0.0.1:${tlsPort}`);
      expect(out).toContain(`https://127.0.0.1:${adminPort}`);
      expect(started.stderr()).toContain(
        `plain HTTP inference listener enabled on 127.0.0.1:${httpPort}`,
      );

      const plain = await fetch(`http://127.0.0.1:${httpPort}/api/hello`);
      expect(plain.status).toBe(200);
      expect(((await plain.json()) as { status: string }).status).toBe("ok");

      const plainHead = await fetch(`http://127.0.0.1:${httpPort}/api/hello`, {
        method: "HEAD",
      });
      expect(plainHead.status).toBe(204);

      const secure = await fetch(`https://127.0.0.1:${tlsPort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(secure.status).toBe(200);
      expect(((await secure.json()) as { status: string }).status).toBe("ok");

      const adminHealth = await fetch(`https://127.0.0.1:${adminPort}/api/hello`, {
        tls: { rejectUnauthorized: false },
      });
      expect(adminHealth.status).toBe(200);

      const adminStatus = await fetch(`https://127.0.0.1:${adminPort}/status.json`, {
        headers: { authorization: "Bearer subproc-admin-key" },
        tls: { rejectUnauthorized: false },
      });
      expect(adminStatus.status).toBe(200);
    } finally {
      const exitCode = await started.stop();
      rmSync(logDir, { recursive: true, force: true });
      expect(exitCode).toBe(0);
      expect(started.stderr()).not.toContain("fatal startup error");
    }
  });
});
