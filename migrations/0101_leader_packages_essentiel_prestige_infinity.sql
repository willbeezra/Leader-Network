-- Migration 0101 — 3 packages LEADER (ESSENTIEL, PRESTIGE, INFINITY)
-- Corrections appliquées vs version initiale :
--   1. pricing_type = 'one_time' (contrainte CHECK : seuls 'one_time' et 'monthly' sont valides)
--   2. Suppression commentaires inline dans VALUES (--) qui cassent le parser D1
--   3. created_at retiré des colonnes explicites (DEFAULT datetime('now') s'applique)
--   4. INSERT OR REPLACE pour rejouer la migration sans erreur

INSERT OR REPLACE INTO packages (
  id, slug, name, title,
  price_usd, bv_value,
  price_monthly, bv_per_payment,
  dreamiles_per_payment,
  pricing_type, payment_mode,
  includes_license,
  is_active, display_order,
  description, features,
  direct_commission_rate
) VALUES (
  'pkg-leader-essentiel',
  'leader-essentiel',
  'LEADER ESSENTIEL',
  'Leader Essentiel',
  349, 175,
  149, 75,
  99,
  'one_time',
  'subscription',
  1,
  1, 30,
  'Offre LEADER ESSENTIEL — acces complet au reseau Leader Network avec Pass Acces Luxia inclus. Entree 349$ puis 149$/mois.',
  '["Acces reseau Leader Network","Pass Acces Luxia (99 DreamMiles inclus)","Licence active","BV entree 175 + BV mensuel 75","Support prioritaire"]',
  0.10
);

INSERT OR REPLACE INTO packages (
  id, slug, name, title,
  price_usd, bv_value,
  price_monthly, bv_per_payment,
  dreamiles_per_payment,
  pricing_type, payment_mode,
  includes_license,
  is_active, display_order,
  description, features,
  direct_commission_rate
) VALUES (
  'pkg-leader-prestige',
  'leader-prestige',
  'LEADER PRESTIGE',
  'Leader Prestige',
  799, 400,
  149, 75,
  99,
  'one_time',
  'subscription',
  1,
  1, 40,
  'Offre LEADER PRESTIGE — acces premium au reseau Leader Network avec Signature Luxia inclus. Entree 799$ puis 149$/mois.',
  '["Acces reseau Leader Network","Signature Luxia (99 DreamMiles inclus)","Licence active","BV entree 400 + BV mensuel 75","Support VIP","Badge Prestige"]',
  0.10
);

INSERT OR REPLACE INTO packages (
  id, slug, name, title,
  price_usd, bv_value,
  price_monthly, bv_per_payment,
  dreamiles_per_payment,
  pricing_type, payment_mode,
  includes_license,
  is_active, display_order,
  description, features,
  direct_commission_rate
) VALUES (
  'pkg-leader-infinity',
  'leader-infinity',
  'LEADER INFINITY',
  'Leader Infinity',
  349, 175,
  149, 75,
  99,
  'one_time',
  'subscription',
  1,
  1, 50,
  'Offre LEADER INFINITY — acces illimite au reseau Leader Network avec Signature Luxia inclus. Entree 349$ puis 149$/mois.',
  '["Acces reseau Leader Network","Signature Luxia (99 DreamMiles inclus)","Licence active","BV entree 175 + BV mensuel 75","Acces prioritaire nouvelles fonctionnalites","Badge Infinity"]',
  0.10
);
