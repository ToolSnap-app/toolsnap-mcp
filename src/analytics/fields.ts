/**
 * Forma normalizada de los campos de texto de un evento de analitica.
 *
 * Una sola tabla de longitudes, aplicada en writeEvent (logger.ts) antes de
 * cualquier salida, para que D1, el log del Worker y Telegram vean lo mismo.
 * Los limites dejan enteros los valores que el servidor genera (direcciones,
 * `anon:<hash>`, `key:<id>`, `oauth:<id>`, UUID de sesion) y los nombres y
 * User-Agent que el panel agrupa.
 */
import { TOOL_SPECS } from "../tools/annotations.js";

export const FIELD_MAX = {
  toolName: 64,
  payer: 128,
  client: 256,
  clientName: 100,
  clientVersion: 64,
  sessionId: 128,
} as const;

/** Etiqueta de `tool_name` cuando el nombre recibido no es de ninguna tool. */
export const UNKNOWN_TOOL = "unknown_tool";

/** Valores de `tool_name` que escribe el propio servidor y no son tools. */
const NON_TOOL_LABELS = ["initialize", "mcp_oauth", "fiat_webhook", "upload_endpoint"];

// TOOL_SPECS y no el registro (src/tools/index.ts): es solo datos, sin ciclos de
// import, y test/analytics-fields.ts comprueba que cubre el registro entero.
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set([...Object.keys(TOOL_SPECS), ...NON_TOOL_LABELS]);

export function isKnownToolName(name: unknown): boolean {
  return typeof name === "string" && KNOWN_TOOL_NAMES.has(name);
}

/** Texto recortado a `max`; lo que no es texto queda en null. */
export function clampText(value: unknown, max: number): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}
