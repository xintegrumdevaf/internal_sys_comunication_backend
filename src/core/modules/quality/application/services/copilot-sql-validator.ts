const FORBIDDEN_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|EXECUTE|CALL|MERGE|REPLACE|VACUUM|ANALYZE|SET|RESET|SHOW|LOCK|PG_SLEEP|PG_READ_FILE|PG_LS_DIR)\b/i;

export type SqlValidationResult =
  | { valid: true; sql: string }
  | { valid: false; error: string };

/**
 * Valida que la consulta SQL generada por la IA sea estrictamente una única sentencia SELECT
 * sobre las vistas del esquema `ia.*`, sin comentarios ni comandos de escritura.
 */
export function validateCopilotSql(rawSql: string): SqlValidationResult {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    return { valid: false, error: "La consulta SQL está vacía." };
  }

  if (trimmed.includes(";")) {
    return { valid: false, error: "Solo se permite una única sentencia SELECT sin punto y coma intermedio." };
  }

  if (/--|\/\*/.test(trimmed)) {
    return { valid: false, error: "No se permiten comentarios SQL." };
  }

  if (!/^(SELECT|WITH)\b/i.test(trimmed)) {
    return { valid: false, error: "Solo se permiten consultas SELECT (o CTE WITH ... SELECT)." };
  }

  const forbiddenMatch = trimmed.match(FORBIDDEN_KEYWORDS);
  if (forbiddenMatch) {
    return {
      valid: false,
      error: `Palabra clave no permitida en consulta de solo lectura: ${forbiddenMatch[0]}.`,
    };
  }

  if (/\bpublic\./i.test(trimmed) || /\bpg_catalog\b/i.test(trimmed) || /\binformation_schema\b/i.test(trimmed)) {
    return {
      valid: false,
      error: "Solo puedes consultar vistas del esquema ia.* (ej. ia.conversations, ia.cases, ia.agents).",
    };
  }

  const hasLimit = /\bLIMIT\s+\d+\b/i.test(trimmed);
  const safeSql = hasLimit ? trimmed : `${trimmed} LIMIT 50`;
  return { valid: true, sql: safeSql };
}
