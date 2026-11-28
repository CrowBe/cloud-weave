import { z } from "zod";

export type ApiErrorStatus = 400 | 403 | 404 | 409 | 502 | 503;

const apiErrorStatusSchema = z.literal([400, 403, 404, 409, 502, 503]);
const remoteRpcErrorSchema = z.object({
  remote: z.literal(true),
  status: apiErrorStatusSchema,
  message: z.string(),
});

export class ApiError extends Error {
  constructor(readonly status: ApiErrorStatus, message: string) {
    super(message);
  }
}

export function parseRpcError(error: unknown): { status: ApiErrorStatus; message: string } | null {
  if (error instanceof ApiError) return { status: error.status, message: error.message };
  const parsed = remoteRpcErrorSchema.safeParse(error);
  return parsed.success ? { status: parsed.data.status, message: parsed.data.message } : null;
}

export function rows<T>(sql: SqlStorage, schema: z.ZodType<T>, query: string, ...args: SqlStorageValue[]): T[] {
  return sql.exec<{ data: string }>(query, ...args).toArray().map(({ data }) => schema.parse(JSON.parse(data)));
}
