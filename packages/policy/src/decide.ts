import { modeSchema } from "@repo/contracts/events";
import { z } from "zod";

const permissionSchema = z.enum(["read", "create", "edit", "execute"]);
export type Permission = z.infer<typeof permissionSchema>;

export function decide(mode: unknown, permission: unknown, network: boolean) {
  if (
    network !== false ||
    !modeSchema.safeParse(mode).success ||
    !permissionSchema.safeParse(permission).success
  )
    return "deny";
  if (permission === "read") return "allow";
  return mode === "code" ? "approve" : "deny";
}
