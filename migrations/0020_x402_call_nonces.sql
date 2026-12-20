-- Reserva de nonces del x402 por llamada (revisión de seguridad 20-12-2026,
-- hallazgo 2: la misma autorización enviada N veces en paralelo se ejecutaba
-- N veces y se liquidaba una).
--
-- Antes de ejecutar una tool de pago por x402 por llamada, el servidor inserta
-- aquí (pagador, nonce). La clave primaria hace la inserción atómica: de varias
-- llamadas concurrentes con la misma autorización solo una inserta la fila y
-- se ejecuta; las demás reciben un 402. Mismo patrón que spend_nonces (0001)
-- para el prepago.
--
-- Ciclo de vida de la fila:
--   - la tool falla           -> se borra (la autorización sigue valiendo; no
--                                 se cobró nada y el cliente puede reintentar)
--   - se intenta liquidar     -> se queda para siempre (gastada, haya ido bien
--                                 o mal la liquidación), y cubre las repeticiones
--                                 aunque el nonce se pierda en KV (TTL de 7 días
--                                 o cuota agotada)
--
-- EIP-3009 hace único el nonce por pagador, no globalmente: de ahí la clave
-- compuesta. Ambos valores en minúsculas.
CREATE TABLE IF NOT EXISTS x402_call_nonces (
  payer      TEXT    NOT NULL,   -- 0x dirección del pagador (authorization.from), minúsculas
  nonce      TEXT    NOT NULL,   -- 0x bytes32 de la autorización EIP-3009, minúsculas
  tool       TEXT    NOT NULL,   -- tool para la que se reservó (auditoría)
  created_at INTEGER NOT NULL,   -- unix segundos
  PRIMARY KEY (payer, nonce)
);
