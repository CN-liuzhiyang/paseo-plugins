import { z } from "zod";

const line = z.string().trim().min(1);
const seq = z.number().int().nonnegative();
const item = z.object({
  label: line,
  path: line.optional(),
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
  detail: line.optional(),
  sourceSeq: seq.optional(),
});

export const resultSummary = z.object({
  conclusion: line,
  contextLabel: line.optional(),
  contextTitle: line.optional(),
  statusDetail: line.optional(),
  unfinished: z.array(item).optional(),
  delivered: z.object({ title: line, items: z.array(item), sourceSeq: seq.optional() }).optional(),
  next: z.object({
    title: line,
    before: line.optional(),
    path: z.array(line).optional(),
    after: line.optional(),
    note: line.optional(),
    scope: z.object({ title: line, lines: z.array(line), sourceSeq: seq.optional() }).optional(),
  }).optional(),
  approvalNotes: z.array(z.object({ callId: line, label: line, note: line.optional() })).optional(),
  costLabel: z.object({ callIds: z.array(line), label: line }).optional(),
});

export const summaryResponse = z.object({ summary: resultSummary.nullable() });
export type ResultSummary = z.output<typeof resultSummary>;

/** Both subprocess and RPC boundaries may see a missing, old or incompatible producer. */
export function readSummaryResponse(value: unknown): ResultSummary | null {
  const parsed = summaryResponse.safeParse(value);
  return parsed.success ? parsed.data.summary : null;
}
