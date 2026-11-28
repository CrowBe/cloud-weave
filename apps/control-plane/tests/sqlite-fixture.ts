import { DatabaseSync } from "node:sqlite";

export function memoryStorage() {
  const database = new DatabaseSync(":memory:");
  const sql = {
    exec: <T>(query: string, ...values: SqlStorageValue[]) => {
      if (!values.length && /;\s*\S/.test(query.trim().replace(/;$/, ""))) {
        database.exec(query);
        return { rowsWritten: 0, toArray: (): T[] => [] };
      }
      const statement = database.prepare(query);
      const bindings = values.map((value) => value instanceof ArrayBuffer ? Buffer.from(value) : value);
      if (statement.columns().length) {
        const rows: unknown = statement.all(...bindings).map((row) => Object.fromEntries(Object.entries(row)
          .map(([key, value]) => [key, value instanceof Uint8Array ? Uint8Array.from(value).buffer : value])));
        return { toArray: () => rows as T[], rowsWritten: 0 };
      }
      const result = statement.run(...bindings);
      return { rowsWritten: Number(result.changes), toArray: (): T[] => [] };
    },
  } as unknown as SqlStorage;
  let nesting = 0;
  const storage = {
    sql,
    transactionSync: <T>(apply: () => T) => {
      const savepoint = `cw_test_${nesting++}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = apply();
        database.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        database.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        throw error;
      } finally {
        nesting--;
      }
    },
  };
  return { storage, close: () => database.close() };
}
