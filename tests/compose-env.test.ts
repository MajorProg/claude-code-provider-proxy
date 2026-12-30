import { describe, expect, test } from "bun:test";
/**
 * docker-compose production shape — the compose file is the production
 * template mirrored to .90, so its `environment:` block carries ONLY
 * `*_PATH`/`*_FILE` path indirections plus non-secret settings. Secret
 * VALUES (legacy `*_API_KEY`, AWS dev creds) are never mapped into the
 * container; local-dev inline keys run via `bun run cli up --local`.
 *
 * Invariants guarded here:
 * - every `${VAR}` referenced by the secret-free production declaration
 *   (deploy/config.jsonc) is mapped in compose (with a container-absolute
 *   default where the declaration uses a bare ref) and documented in
 *   .env.example — the drift that silently benched provider keys before;
 * - no secret-value env name is mapped;
 * - all three listeners (8787 plain inference, 8789 HTTPS inference,
 *   ADMIN_PORT admin) publish on BIND_IP + loopback only, never 0.0.0.0
 *   host-side;
 * - secrets/tls mounts are read-only, the config mount stays read-write.
 */
import { readFileSync } from "node:fs";

const declaration = readFileSync("deploy/config.jsonc", "utf8");
const compose = readFileSync("docker-compose.yml", "utf8");
const dockerfile = readFileSync("Dockerfile", "utf8");
const envExample = readFileSync(".env.example", "utf8");

function envRefs(text: string): Set<string> {
  const refs = [...text.matchAll(/\$\{([A-Z_][A-Z0-9_]*)(?:::-?)?/g)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
  return new Set(refs.filter((r) => r !== "ENV" && r !== "VAR"));
}

function composeEnvNames(): Set<string> {
  // environment: block entries look like `      NAME: "${NAME:-…}"`.
  const names = [...compose.matchAll(/^ {6}([A-Z_][A-Z0-9_]*):/gm)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
  return new Set(names);
}

function envExampleNames(): Set<string> {
  const names = [...envExample.matchAll(/^\s*#?\s*([A-Z_][A-Z0-9_]*)=/gm)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
  return new Set(names);
}

describe("docker-compose environment covers deploy/config.jsonc env refs", () => {
  test("every declaration ${VAR} is mapped into the container", () => {
    const missing = [...envRefs(declaration)].filter((name) => !composeEnvNames().has(name));
    expect(missing).toEqual([]);
  });

  test("every declaration ${VAR} is documented in .env.example", () => {
    const documented = envExampleNames();
    const missing = [...envRefs(declaration)].filter((name) => !documented.has(name));
    expect(missing).toEqual([]);
  });

  test("the file-backed inbound key is a required (:?) compose variable", () => {
    expect(compose).toContain('PROXY_INBOUND_KEY_FILE: "${PROXY_INBOUND_KEY_FILE:?');
  });

  test("setup's *_FILE names and the declaration's *_PATH names map to the same files", () => {
    expect(compose).toContain('PROXY_INBOUND_KEY_PATH: "${PROXY_INBOUND_KEY_PATH:-/app/secrets/');
    expect(compose).toContain('CCPP_ADMIN_KEY_PATH: "${CCPP_ADMIN_KEY_PATH:-/app/secrets/');
    expect(compose).toContain('ADMIN_KEY_FILE: "${ADMIN_KEY_FILE:-}"');
  });

  test("the zai credential pool path refs are fully mapped (the 2026-10-12 drift)", () => {
    const mapped = composeEnvNames();
    for (const name of ["ZAI_API_KEY_FILE", "ZAI_API_KEY_SECONDARY_FILE"]) {
      expect(mapped.has(name)).toBe(true);
    }
  });

  test("TLS path refs default to the /app/tls container mount", () => {
    expect(compose).toContain('TLS_CERT_PATH: "${TLS_CERT_PATH:-/app/tls/');
    expect(compose).toContain('TLS_KEY_PATH: "${TLS_KEY_PATH:-/app/tls/');
  });

  test("non-secret listener settings are mapped (HOST/PORT/ADMIN_HOST/ADMIN_PORT/CONFIG_PATH)", () => {
    const mapped = composeEnvNames();
    for (const name of ["HOST", "PORT", "ADMIN_HOST", "ADMIN_PORT", "CONFIG_PATH"]) {
      expect(mapped.has(name)).toBe(true);
    }
    // ADMIN_HOST must reach the container so the published admin port works:
    // an explicit env host wins over the all-interfaces downgrade in
    // startListeners, and the production declaration's TLS keeps the
    // non-loopback admin bind legal.
    expect(compose).toContain('ADMIN_HOST: "${ADMIN_HOST:-0.0.0.0}"');
    expect(compose).toContain('CONFIG_PATH: "/app/config.local.jsonc"');
    // CCPP_COMMIT/CCPP_VERSION are build args baked into the image ENV that
    // /api/hello reports — never mapped in `environment:` (an empty default
    // would override the baked value and report "unknown" in-container).
    expect(mapped.has("CCPP_COMMIT")).toBe(false);
    expect(mapped.has("CCPP_VERSION")).toBe(false);
    expect(compose).toContain('CCPP_COMMIT: "${CCPP_COMMIT:-}"');
  });
});

describe("docker-compose carries no secret values (production shape)", () => {
  test("no legacy *_API_KEY value mapping (only *_FILE indirections)", () => {
    const mapped = composeEnvNames();
    const secretValued = [...mapped].filter(
      (name) => name.endsWith("_API_KEY") || name === "PROXY_INBOUND_KEY",
    );
    expect(secretValued).toEqual([]);
  });

  test("no AWS dev credentials are mapped", () => {
    const mapped = composeEnvNames();
    for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) {
      expect(mapped.has(name)).toBe(false);
    }
  });

  test("the Meta lane is gone from compose and .env.example (blocked in the declaration)", () => {
    expect(composeEnvNames().has("META_API_KEY")).toBe(false);
    expect(envExampleNames().has("META_API_KEY")).toBe(false);
  });
});

describe("docker-compose ports and volumes (production shape)", () => {
  test("all three inference/admin listeners publish on BIND_IP + loopback, never 0.0.0.0 host-side", () => {
    expect(compose).toContain("${PORT:-8787}:8787");
    expect(compose).toContain("${TLS_INFERENCE_PORT:-8789}:8789");
    expect(compose).toContain("${ADMIN_PORT:-8788}:${ADMIN_PORT:-8788}");
    expect(compose).toContain("127.0.0.1:${PORT:-8787}:8787");
    expect(compose).toContain("127.0.0.1:${TLS_INFERENCE_PORT:-8789}:8789");
    expect(compose).toContain("127.0.0.1:${ADMIN_PORT:-8788}:${ADMIN_PORT:-8788}");
    // BIND_IP gates all three LAN mappings.
    expect(compose.split("${BIND_IP:?").length - 1).toBe(3);
    expect(compose).not.toContain('"0.0.0.0:');
  });

  test("secrets and tls mount read-only; config stays read-write; logs persist", () => {
    expect(compose).toContain("./secrets:/app/secrets:ro");
    expect(compose).toContain("./tls:/app/tls:ro");
    expect(compose).toContain("./config.local.jsonc:/app/config.local.jsonc:rw");
    expect(compose).toContain("./logs:/app/logs");
  });
});

describe("Dockerfile production shape", () => {
  test("exposes all three ports: plain inference, admin, and HTTPS inference", () => {
    expect(dockerfile).toContain("EXPOSE 8787 8788 8789");
  });

  test("does not bake the deploy declaration into the image (runtime mount)", () => {
    expect(dockerfile).not.toContain("COPY deploy");
  });
});

describe("HTTPS-capable /api/hello healthchecks (Task 2.4 + dual-listener)", () => {
  const HEALTHCHECK_CODE =
    "const h=(u,t)=>fetch(u,{method: 'HEAD',...(t?{tls:{rejectUnauthorized: false}}:{})}); let ok=false; try{ok=(await h('https://127.0.0.1:8789/api/hello',true)).ok}catch{} try{if(!ok)ok=(await h('https://127.0.0.1:8787/api/hello',true)).ok}catch{} try{if(!ok)ok=(await h('http://127.0.0.1:8787/api/hello',false)).ok}catch{} process.exit(ok ? 0 : 1)";

  function assertHttpsProbe(text: string): void {
    // The three probes are present, unique and tried in order: dual HTTPS
    // 8789 -> single-listener TLS HTTPS 8787 -> dev plain HTTP 8787.
    const probes = [
      "https://127.0.0.1:8789/api/hello",
      "https://127.0.0.1:8787/api/hello",
      "http://127.0.0.1:8787/api/hello",
    ];
    let previous = -1;
    for (const probe of probes) {
      const index = text.indexOf(probe);
      expect(index).toBeGreaterThan(previous);
      expect(text.indexOf(probe, index + 1)).toBe(-1);
      previous = index;
    }
    expect(text).toContain("method: 'HEAD'");
    expect(text).toContain("rejectUnauthorized: false");
    // Still 2xx-only.
    expect(text).toContain("process.exit(ok ? 0 : 1)");
    expect(text).not.toContain("status < 300");
    expect(text).not.toContain(".status === 204");
  }

  test("Dockerfile HEALTHCHECK probes HTTPS 8789, HTTPS 8787, then HTTP 8787", () => {
    assertHttpsProbe(dockerfile);
    expect(dockerfile).toContain(HEALTHCHECK_CODE);
  });

  test("docker-compose healthcheck probes HTTPS 8789, HTTPS 8787, then HTTP 8787", () => {
    assertHttpsProbe(compose);
    expect(compose).toContain(HEALTHCHECK_CODE);
  });

  test("Dockerfile and compose healthchecks carry byte-identical probe code", () => {
    const extractProbe = (text: string): string => {
      const start = text.indexOf("const h=(u,t)=>");
      const endMarker = "process.exit(ok ? 0 : 1)";
      const end = text.indexOf(endMarker, start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return text.slice(start, end + endMarker.length);
    };
    const dockerProbe = extractProbe(dockerfile);
    expect(dockerProbe).toBe(extractProbe(compose));
    expect(dockerProbe).toBe(HEALTHCHECK_CODE);
  });
});
