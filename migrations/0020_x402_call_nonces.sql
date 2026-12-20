-- Reserva de nonces de x402 (revisiones de seguridad del 20-12-2026: PR #180
-- hallazgo 2 y PR #181). La misma autorización enviada N veces en paralelo se
-- ejecutaba N veces y se liquidaba una; tres depósitos paralelos con la misma
-- autorización abonaban tres veces.
--
-- Antes de ejecutar una tool de pago por x402 por llamada, y antes de liquidar
-- un account_deposit, el servidor inserta aquí (pagador, nonce). La clave
-- primaria hace la inserción atómica: de varias llamadas concurrentes con la
-- misma autorización solo una inserta la fila y sigue; las demás reciben un
-- 402. Mismo patrón que spend_nonces (0001) para el prepago.
--
-- Ciclo de vida de la fila:
--   - la tool falla         -> se borra (no se cobró nada y la firma sigue
--                               valiendo; el cliente puede reintentar con ella)
--   - se intenta liquidar   -> se queda (gastada, haya ido bien o mal), y cubre
--                               las repeticiones aunque el nonce se pierda en KV
--                               (TTL de 7 días o cuota agotada)
--   - account_deposit       -> nunca se borra
--
-- resolved = 0 marca una llamada en curso de una tool con coste propio: el
-- servidor no deja empezar otra del mismo pagador mientras haya una sin
-- resolver de menos de 120 s (cinco autorizaciones distintas con saldo para
-- una ya no hacen cinco llamadas a fal). Se pone a 1 al intentar liquidar.
--
-- valid_before es el de la autorización EIP-3009. El verificador no acepta
-- autorizaciones válidas más de una hora, así que una fila con
-- valid_before < ahora ya no puede volver a usarse y se puede purgar sin
-- reabrir las repeticiones (la purga no está hecha).
--
-- EIP-3009 hace único el nonce por pagador, no globalmente: de ahí la clave
-- compuesta. Ambos valores en minúsculas. WITHOUT ROWID: la clave primaria es
-- la propia tabla, sin índice aparte, así que una inserción es una escritura.
--
-- Esta migración se modificó antes de aplicarse en ningún sitio (PR #181).
CREATE TABLE IF NOT EXISTS x402_call_nonces (
  payer        TEXT    NOT NULL,   -- 0x dirección del pagador (authorization.from), minúsculas
  nonce        TEXT    NOT NULL,   -- 0x bytes32 de la autorización EIP-3009, minúsculas
  tool         TEXT    NOT NULL,   -- tool para la que se reservó, o account_deposit (auditoría)
  valid_before INTEGER NOT NULL,   -- authorization.validBefore, unix segundos
  resolved     INTEGER NOT NULL,   -- 0 = en curso (tool con coste propio), 1 = resuelta
  created_at   INTEGER NOT NULL,   -- unix segundos
  tx_hash      TEXT,               -- transacción aceptada como pago (NULL hasta entonces)
  PRIMARY KEY (payer, nonce)
) WITHOUT ROWID;

-- Una transacción paga una sola autorización (revisión de la PR #181,
-- decisión 14). La regla de pago ya lo garantiza (una llamada directa a
-- transferWithAuthorization gasta un solo nonce); esto lo hace imposible
-- también en la base, sea cual sea el camino que acepte el pago.
CREATE UNIQUE INDEX IF NOT EXISTS idx_x402_call_nonces_tx
  ON x402_call_nonces (tx_hash) WHERE tx_hash IS NOT NULL;

-- Solo las reservas en curso (resolved = 0), para que la comprobación «este
-- pagador ya tiene una llamada en vuelo» lea una o dos filas y no todo el
-- historial del pagador (las filas leídas son el presupuesto escaso de D1).
CREATE INDEX IF NOT EXISTS idx_x402_call_nonces_in_flight
  ON x402_call_nonces (payer, created_at) WHERE resolved = 0;

-- Abono de depósitos x402, uno por (pagador, nonce) (revisión de la PR #181,
-- decisión 10). El abono inserta aquí en la misma transacción (batch de D1)
-- que suma el saldo y escribe el ledger: si la fila ya existe, la transacción
-- entera se deshace y no se abona dos veces, venga el segundo intento de una
-- repetición, de una conciliación a mano o de un futuro cron.
CREATE TABLE IF NOT EXISTS x402_deposit_credits (
  payer        TEXT    NOT NULL,   -- authorization.from, minúsculas
  nonce        TEXT    NOT NULL,   -- authorization.nonce, minúsculas
  credited_to  TEXT    NOT NULL,   -- dirección o cuenta abonada (credit_to)
  amount_micro INTEGER NOT NULL,
  tx_hash      TEXT    NOT NULL,   -- transacción que nos pagó (comprobada en cadena)
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (payer, nonce)
) WITHOUT ROWID;
