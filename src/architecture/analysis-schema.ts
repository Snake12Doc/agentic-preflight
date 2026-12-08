import * as z from "zod/v4";

export const identifier = z.string().min(1);
export const count = z.int().nonnegative();
export const confidence = z.number().min(0).max(1);

export const summarySchema = z.object({
  files: count,
  assignedFiles: count,
  unassignedFiles: count,
  dependencies: count,
  critical: count,
  major: count,
  minor: count,
  info: count,
});

export const findingSchema = z.object({
  ruleId: identifier,
  severity: z.enum(["CRITICAL", "MAJOR", "MINOR", "INFO"]),
  title: z.string(),
  message: z.string(),
  file: identifier,
  evidence: z.string(),
  line: z.int().positive().exactOptional(),
  relatedFile: identifier.exactOptional(),
  relatedFiles: z.array(identifier).exactOptional(),
  layer: identifier.exactOptional(),
  dependencyTarget: identifier.exactOptional(),
  confidence: confidence.exactOptional(),
});

const severityKeys = {
  CRITICAL: "critical",
  MAJOR: "major",
  MINOR: "minor",
  INFO: "info",
} as const;

export function hasConsistentCounts({ summary, findings }: {
  summary: z.output<typeof summarySchema>;
  findings: readonly z.output<typeof findingSchema>[];
}): boolean {
  if (summary.assignedFiles + summary.unassignedFiles !== summary.files) return false;

  const counts = { critical: 0, major: 0, minor: 0, info: 0 };
  for (const { severity } of findings) counts[severityKeys[severity]] += 1;
  return Object.values(severityKeys).every((key) => summary[key] === counts[key]);
}
