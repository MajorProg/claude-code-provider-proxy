/**
 * BIND_IP derivation and verification (DESIGN §16).
 *
 * The proxy's published port must bind to a specific LAN IPv4 — never 0.0.0.0,
 * never a VPN/virtual interface. This module derives that address portably from
 * os.networkInterfaces() (works on Windows/macOS/Linux without shelling out to
 * ipconfig/ip) and can verify a user-supplied value the same way.
 *
 * "Available on the LAN" here means the address is actually ASSIGNED to a
 * local, up, physical interface — that is exactly the precondition for a
 * successful bind(). We deliberately do NOT probe reachability (ping): a bind
 * depends on local assignment, not on whether a peer answers.
 */
import { networkInterfaces } from "node:os";

/**
 * The shape os.networkInterfaces() returns: a name -> address-list map. Callers
 * that derive or verify a BIND_IP accept a {@link NetworkInterfaceSource}, so the
 * OS lookup is an ordinary injectable parameter (defaulting to the real OS) and
 * the "no private LAN interface" path is reachable in a hermetic test.
 */
export type NetworkInterfaceMap = ReturnType<typeof networkInterfaces>;
export type NetworkInterfaceSource = () => NetworkInterfaceMap;

/** Interface-name fragments that indicate VPN / virtual / container NICs. */
const VIRTUAL_NAME_PATTERNS = [
  "utun", // macOS VPN tunnels
  "tun", // generic tunnels
  "tap", // TAP adapters
  "ppp", // point-to-point / dial VPNs
  "bridge", // macOS/Docker bridges
  "br-", // Linux bridge interfaces (docker0 bridges, br-xxxx)
  "virbr", // libvirt virtual bridges
  "vnic", // virtualization NICs
  "vmenet", // macOS VM networking
  "vboxnet", // VirtualBox host-only
  "vbox", // VirtualBox adapters ("VirtualBox Host-Only Network")
  "virtualbox",
  "vmnet", // VMware
  "docker", // docker0
  "veth", // container veth pairs
  "podman", // Podman bridges
  "cni", // Kubernetes CNI (cni0/flannel.1)
  "flannel", // Flannel overlay
  "wg", // WireGuard
  "zt", // ZeroTier
  "tailscale", // Tailscale
  "loopback", // Windows loopback naming
];

function isVirtualName(name: string): boolean {
  const lower = name.toLowerCase();
  return VIRTUAL_NAME_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Strict dotted-quad parser: exactly four decimal octets, each matching
 * `0|[1-9]\d{0,2}` (no leading zeros, hex, exponents, signs, spaces, or empty
 * segments — `Number()` coercion would accept several of those).
 */
function parseStrictIPv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

/** True if `ip` is an RFC-1918 private IPv4 address. */
export function isPrivateIPv4(ip: string): boolean {
  const parsed = parseStrictIPv4(ip);
  if (parsed === null) return false;
  const [a, b] = parsed;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

export interface BindCandidate {
  ip: string;
  iface: string;
}

/**
 * Enumerate all candidate LAN IPv4 addresses: non-internal, private-range,
 * on a non-virtual/non-VPN interface. Returned in interface-enumeration order.
 */
export function listBindCandidates(
  net: NetworkInterfaceSource = networkInterfaces,
): BindCandidate[] {
  const out: BindCandidate[] = [];
  const ifaces = net();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || isVirtualName(name)) continue;
    for (const a of addrs) {
      // Node types IPv4 family as "IPv4" (older) or 4 (newer); accept both.
      const isV4 = a.family === "IPv4" || (a.family as unknown) === 4;
      if (!isV4 || a.internal) continue;
      if (isPrivateIPv4(a.address)) out.push({ ip: a.address, iface: name });
    }
  }
  return out;
}

/**
 * Derive the best BIND_IP automatically. Returns the first safe candidate, or
 * null when none can be found (e.g. VPN-only host) — callers must then fail
 * loudly and ask the user to set BIND_IP explicitly, rather than guessing.
 */
export function deriveBindIp(net: NetworkInterfaceSource = networkInterfaces): string | null {
  const candidates = listBindCandidates(net);
  return candidates[0]?.ip ?? null;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "not-private" | "not-present" | "virtual" };

/**
 * Verify a user-supplied BIND_IP is safe and actually assigned to a local
 * physical interface. Used to catch stale/wrong values before Docker fails at
 * bind time.
 */
export function verifyBindIp(
  ip: string,
  net: NetworkInterfaceSource = networkInterfaces,
): VerifyResult {
  if (!isPrivateIPv4(ip)) return { ok: false, reason: "not-private" };
  const ifaces = net();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (a.address !== ip) continue;
      if (isVirtualName(name)) return { ok: false, reason: "virtual" };
      return { ok: true };
    }
  }
  return { ok: false, reason: "not-present" };
}
