export interface PgConnection {
  connectionString: string;
  ssl: false | { rejectUnauthorized: boolean };
}

/**
 * Render's internal DATABASE_URL has no TLS. External URLs use sslmode=require.
 * SSL is enabled only for an explicit require flag so private-network connections stay plain.
 */
export function postgresSsl(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): false | { rejectUnauthorized: boolean } {
  if (env.DATABASE_SSL === "true" || env.PGSSLMODE === "require") {
    return { rejectUnauthorized: false };
  }
  const mode = sslModeOf(connectionString);
  if (mode === "require") return { rejectUnauthorized: false };
  if (mode === "verify-ca" || mode === "verify-full") return { rejectUnauthorized: true };
  return false;
}

export function pgConnection(connectionString: string, env: NodeJS.ProcessEnv = process.env): PgConnection {
  const ssl = postgresSsl(connectionString, env);
  return { connectionString: stripSslMode(connectionString), ssl };
}

function sslModeOf(connectionString: string): string | null {
  try {
    return new URL(connectionString).searchParams.get("sslmode");
  } catch {
    return null;
  }
}

function stripSslMode(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    url.searchParams.delete("sslmode");
    return url.toString();
  } catch {
    return connectionString;
  }
}

/** Convert `?` placeholders to `$1` style for node-postgres. */
export function toPostgresPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}
