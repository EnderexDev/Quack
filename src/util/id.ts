import { randomBytes } from "crypto";

/**
 * Generate a unique GUID for tracking instances
 */
export function generateGUID(): string {
  return randomBytes(16).toString("hex");
}
