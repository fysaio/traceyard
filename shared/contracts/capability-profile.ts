import { z } from "zod";

const relativePath = z
  .string()
  .min(1)
  .max(240)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes(".."));

export const capabilityProfileSchema = z
  .object({
    schemaVersion: z.literal(1),
    repository: z.object({ root: z.string(), identity: z.string() }).strict(),
    packageManager: z
      .object({
        name: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"]),
        major: z.number().int().positive().nullable(),
        source: z.enum(["packageManager", "lockfile", "default", "unknown"]),
        installRoot: relativePath,
        lockfile: relativePath.nullable(),
      })
      .strict(),
    workspaces: z
      .array(
        z
          .object({
            directory: relativePath,
            name: z.string().max(150),
            scripts: z.array(z.string().max(80)).max(50),
            testRunner: z.enum(["vitest", "jest", "pytest", "node", "unknown"]),
            adapters: z.array(z.enum(["vitest", "jest", "pytest"])).max(3),
          })
          .strict(),
      )
      .max(50),
    entryPoints: z
      .array(
        z
          .object({
            path: relativePath,
            kind: z.enum(["test", "script"]),
            packageDirectory: relativePath,
            adapter: z.enum(["vitest", "jest", "pytest"]).nullable(),
          })
          .strict(),
      )
      .max(100),
    policy: z
      .object({
        status: z.enum(["none", "present", "invalid", "unknown"]),
        path: relativePath.nullable(),
      })
      .strict(),
    ci: z
      .object({
        present: z.boolean(),
        workflows: z.array(relativePath).max(50),
        hints: z.array(z.string().max(240)).max(20),
      })
      .strict(),
    prerequisites: z
      .array(
        z
          .object({
            name: z.string().max(80),
            status: z.enum(["present", "missing", "unknown"]),
            detail: z.string().max(240),
          })
          .strict(),
      )
      .max(30),
    limitations: z.array(z.string().max(300)).max(20),
    observational: z.literal(true),
  })
  .strict();

export type CapabilityProfile = z.infer<typeof capabilityProfileSchema>;
