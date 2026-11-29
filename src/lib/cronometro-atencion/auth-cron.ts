import { timingSafeEqual } from "node:crypto";

/**
 * Comparación en tiempo constante del header Authorization Bearer contra el secreto de cron.
 * Usa buffers UTF-8 de igual longitud para `crypto.timingSafeEqual` sin revelar el secreto.
 */
export function verificarBearerSecretoSeguro(
  authHeader: string | null | undefined,
  secret: string | null | undefined
): boolean {
  if (!authHeader || !secret) return false;
  const esperado = `Bearer ${secret}`;
  const a = Buffer.from(authHeader, "utf8");
  const b = Buffer.from(esperado, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
