/**
 * Reasoning-effort vocabulary (swarm requirements §1.4).
 *
 * Task 1.2 creates this module with only the ladder type/constant so
 * inbound-key `defaultEffort` config can be typed/validated; Task 3.1 extends
 * the module with provider capability wire mappings.
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORT_LADDER: readonly ReasoningEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
