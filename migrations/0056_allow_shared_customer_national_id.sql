-- Permite que múltiples contactos/números de teléfono compartan la misma cédula (p. ej. familiares o terceros del titular).
DO $$
DECLARE
  con_name text;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
  WHERE t.relname = 'customer'
    AND c.contype = 'u'
    AND a.attname = 'national_id'
  LIMIT 1;

  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE customer DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

DROP INDEX IF EXISTS customer_national_id_key;
CREATE INDEX IF NOT EXISTS idx_customer_national_id ON customer (national_id) WHERE national_id IS NOT NULL;
