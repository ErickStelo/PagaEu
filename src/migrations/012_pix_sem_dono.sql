CREATE TABLE pix_sem_dono (
  mp_payment_id text PRIMARY KEY,
  valor_centavos integer NOT NULL CHECK (valor_centavos > 0),
  txid text,
  aprovado_em timestamptz NOT NULL,
  visto_em timestamptz NOT NULL
);
