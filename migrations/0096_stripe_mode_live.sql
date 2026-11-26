-- Migration 0096 : Passer Stripe en mode 'live' dans payment_gateway_config
-- La config a été créée en mode 'test' mais les clés sont sk_live_ / pk_live_
UPDATE payment_gateway_config
SET value = 'live', updated_at = datetime('now')
WHERE gateway = 'stripe_api' AND key = 'mode';
