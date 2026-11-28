export interface Migration {
  version: number;
  sql: string;
}

export function applyMigrations(
  sql: Pick<SqlStorage, "exec">,
  migrations: readonly Migration[],
  atomic: (apply: () => void) => void = (apply) => apply(),
): void {
  sql.exec("CREATE TABLE IF NOT EXISTS _cw_migrations (version INTEGER PRIMARY KEY)");
  const versions = [...migrations].sort((a, b) => a.version - b.version);
  if (versions.some(({ version }, index) => !Number.isSafeInteger(version) || version <= 0 ||
    version === versions[index - 1]?.version)) throw new Error("Invalid migration versions");
  for (const migration of versions) {
    atomic(() => {
      if (sql.exec("SELECT version FROM _cw_migrations WHERE version = ?", migration.version).toArray().length) return;
      sql.exec(migration.sql);
      sql.exec("INSERT INTO _cw_migrations VALUES (?)", migration.version);
    });
  }
}
