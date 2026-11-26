-- Migration 0105 — Correction prix, BV et features officiels des 8 packs
-- Source : charte officielle récapitulatif 8 packs (sept. 2026)
-- Packs concernés : EZRA START/PRO/ELITE · LUXIA ACCESS/SIGNATURE · LEADER ESSENTIEL/PRESTIGE/INFINITY

-- ══════════════════════════════════════════════════════════════════
-- 1. EZRA START (ex pkg-ezra-debutant)
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  is_active, display_order, category_id, currency,
  direct_commission_rate, features
) VALUES (
  'pkg-ezra-debutant',
  'ezra-start',
  'EZRA START',
  'Ezra Start',
  'Comprendre. Apprendre. Commencer.',
  49, 30, 49, 30,
  0, 'monthly', 'subscription',
  1, 10, 'cat-ezra', 'USD',
  0.10,
  '[
    "COMPRENDRE & APPRENDRE — Signaux de trading : jusqu''à 4 par semaine",
    "COMPRENDRE & APPRENDRE — Annuaire des traders et leurs performances",
    "COMPRENDRE & APPRENDRE — Archives des signaux",
    "COMPRENDRE & APPRENDRE — LexiCount : calculateur de lot",
    "COMPRENDRE & APPRENDRE — MindX Academy : niveau débutant",
    "COMMUNAUTÉ — Tableau de bord client",
    "COMMUNAUTÉ — Coaching de groupe",
    "COMMUNAUTÉ — Onboarding : prise en main accompagnée"
  ]'
);

-- ══════════════════════════════════════════════════════════════════
-- 2. EZRA PRO (ex pkg-ezra-avance)
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  is_active, display_order, category_id, currency,
  direct_commission_rate, features
) VALUES (
  'pkg-ezra-avance',
  'ezra-pro',
  'EZRA PRO',
  'Ezra Pro',
  'Analyser. Progresser. Se perfectionner.',
  129, 60, 49, 30,
  0, 'monthly', 'subscription',
  1, 20, 'cat-ezra', 'USD',
  0.10,
  '[
    "TRADING — Signaux de trading : jusqu''à 6 par semaine au total",
    "TRADING — Annuaire des traders et leurs performances",
    "TRADING — Archives des signaux",
    "TRADING — LexiCount : calculateur de lot",
    "TRADING — OptiMax : outil d''analyse de marché",
    "TRADING — Risk Management Pro",
    "TRADING — DynamIX : sessions live avec les traders",
    "TRADING — AI Ezra : assistant IA trading",
    "ÉDUCATION — MindX Academy : niveaux débutant et intermédiaire",
    "COACHING — Lexi Coach : coach IA comportemental",
    "COACHING — Coaching de groupe renforcé",
    "COACHING — Coaching individuel sur demande",
    "COMMUNAUTÉ — Tableau de bord client",
    "COMMUNAUTÉ — Onboarding"
  ]'
);

-- ══════════════════════════════════════════════════════════════════
-- 3. EZRA ELITE (ex pkg-ezra-expert)
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  is_active, display_order, category_id, currency,
  direct_commission_rate, features
) VALUES (
  'pkg-ezra-expert',
  'ezra-elite',
  'EZRA ELITE',
  'Ezra Elite',
  'Maîtriser. Devenir autonome. Exceller.',
  179, 100, 49, 30,
  0, 'monthly', 'subscription',
  1, 30, 'cat-ezra', 'USD',
  0.10,
  '[
    "TRADING — Signaux de trading : jusqu''à 8 par semaine au total",
    "TRADING — Annuaire des traders et leurs performances",
    "TRADING — Archives des signaux",
    "TRADING — LexiCount : calculateur de lot",
    "TRADING — OptiMax : accès complet",
    "TRADING — Risk Management Pro : accès complet",
    "TRADING — DynamIX : accès complet",
    "TRADING — AI Ezra : accès complet",
    "TRADING — LYRA : accès limité",
    "ÉDUCATION — MindX Academy : niveaux débutant, intermédiaire et avancé",
    "COACHING — Lexi Coach : accès complet",
    "COACHING — Coaching de groupe renforcé",
    "COACHING — Coaching individuel renforcé",
    "COACHING — Mentorat",
    "COMMUNAUTÉ — Tableau de bord client",
    "COMMUNAUTÉ — Onboarding"
  ]'
);

-- Réactiver les packs EZRA désactivés en migration 0032
UPDATE packages SET is_active = 1
WHERE id IN ('pkg-ezra-debutant', 'pkg-ezra-avance', 'pkg-ezra-expert');

-- ══════════════════════════════════════════════════════════════════
-- 4. LUXIA ACCESS (ex pkg-luxia-pass-acces)
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  is_active, display_order, category_id, currency,
  direct_commission_rate, features
) VALUES (
  'pkg-luxia-pass-acces',
  'luxia-access',
  'LUXIA ACCESS',
  'Luxia Access',
  'L''essentiel pour profiter.',
  199, 100, 99, 50,
  99, 'monthly', 'subscription',
  1, 10, 'cat-luxia', 'USD',
  0.10,
  '[
    "LIFESTYLE — Conciergerie Lifestyle : voyages, restaurants, sorties, demandes sur mesure",
    "VOYAGES — ÉLAN : vols, hôtels, croisières, séjours et location de voiture",
    "ÉVÉNEMENTS — EVENTS : billetterie et accès à des événements exclusifs",
    "MARKETPLACE — LEADX : marketplace et offres sélectionnées",
    "SÉJOURS — DREAMPASS : séjours sélectionnés et réductions",
    "SÉJOURS — DREAMTOUR : voyages organisés et expériences uniques",
    "IDÉAL POUR — Profiter d''un accès lifestyle complet à un tarif accessible"
  ]'
);

-- ══════════════════════════════════════════════════════════════════
-- 5. LUXIA SIGNATURE (ex pkg-luxia-signature)
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  is_active, display_order, category_id, currency,
  direct_commission_rate, features
) VALUES (
  'pkg-luxia-signature',
  'luxia-signature',
  'LUXIA SIGNATURE',
  'Luxia Signature',
  'L''excellence sans limites.',
  299, 150, 99, 50,
  198, 'monthly', 'subscription',
  1, 20, 'cat-luxia', 'USD',
  0.10,
  '[
    "LIFESTYLE — Conciergerie Lifestyle : voyages, restaurants, sorties et demandes sur mesure",
    "VOYAGES — ÉLAN : vols, hôtels, croisières, séjours et location de voiture",
    "ÉVÉNEMENTS — EVENTS : billetterie et événements exclusifs",
    "MARKETPLACE — LEADX : marketplace et offres sélectionnées",
    "SÉJOURS — DREAMPASS : séjours sélectionnés et réductions",
    "SÉJOURS — DREAMTOUR : voyages organisés et expériences uniques",
    "SIGNATURE — DREAMWELCOME : séjour de bienvenue réservé Signature",
    "SIGNATURE — DREAMPASS SIGNATURE : séjours d''exception et avantages prioritaires",
    "SIGNATURE — Priorité DREAMTOUR : accès prioritaire",
    "SIGNATURE — Expériences Signature : expériences VIP et événements privés",
    "IDÉAL POUR — L''excellence sans limites, avec 2 DreamMiles par dollar éligible"
  ]'
);

-- Réactiver les packs LUXIA désactivés en migration 0032
UPDATE packages SET is_active = 1
WHERE id IN ('pkg-luxia-pass-acces', 'pkg-luxia-signature');

-- ══════════════════════════════════════════════════════════════════
-- 6. LEADER ESSENTIEL
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  includes_license, is_active, display_order,
  currency, direct_commission_rate, features
) VALUES (
  'pkg-leader-essentiel',
  'leader-essentiel',
  'LEADER ESSENTIEL',
  'Leader Essentiel',
  'Les bases pour démarrer et avancer.',
  349, 180, 149, 90,
  99, 'one_time', 'subscription',
  1, 1, 30,
  'USD', 0.10,
  '[
    "LEADER — Club privé LEADER",
    "LEADER — Campus & Will Be Coaching",
    "LEADER — Université de l''IA",
    "LEADER — LYRA : accès limité à 1 000 $",
    "LEADER — Accès au plan de rémunération",
    "EZRA START INCLUS — Jusqu''à 4 signaux de trading par semaine",
    "EZRA START INCLUS — MindX Academy niveau débutant",
    "EZRA START INCLUS — LexiCount, archives signaux, coaching de groupe",
    "LUXIA ACCESS INCLUS — Conciergerie Lifestyle, ÉLAN, EVENTS",
    "LUXIA ACCESS INCLUS — LEADX, DREAMPASS, DREAMTOUR",
    "IDÉAL POUR — Démarrer dans l''écosystème LEADER avec les bases complètes"
  ]'
);

-- ══════════════════════════════════════════════════════════════════
-- 7. LEADER PRESTIGE
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  includes_license, is_active, display_order,
  currency, direct_commission_rate, features
) VALUES (
  'pkg-leader-prestige',
  'leader-prestige',
  'LEADER PRESTIGE',
  'Leader Prestige',
  'Plus d''outils, plus d''opportunités.',
  949, 500, 149, 90,
  198, 'one_time', 'subscription',
  1, 1, 40,
  'USD', 0.10,
  '[
    "LEADER — Club privé LEADER",
    "LEADER — Campus & Will Be Coaching",
    "LEADER — Université de l''IA",
    "LEADER — Ressources du Club élargies",
    "LEADER — Accès à SYNEX",
    "LEADER — LYRA : accès limité à 2 000 $",
    "LEADER — Accès au plan de rémunération",
    "EZRA PRO INCLUS — Jusqu''à 6 signaux de trading par semaine",
    "EZRA PRO INCLUS — MindX Academy niveaux débutant et intermédiaire",
    "EZRA PRO INCLUS — OptiMax, Risk Management Pro, DynamIX",
    "EZRA PRO INCLUS — AI Ezra, Lexi Coach, coaching individuel",
    "LUXIA SIGNATURE INCLUS — Conciergerie, ÉLAN, EVENTS, LEADX",
    "LUXIA SIGNATURE INCLUS — DreamWelcome, DreamPass Signature, Expériences VIP",
    "IDÉAL POUR — Accélérer avec un accès EZRA PRO et LUXIA SIGNATURE complets"
  ]'
);

-- ══════════════════════════════════════════════════════════════════
-- 8. LEADER INFINITY
-- ══════════════════════════════════════════════════════════════════
INSERT OR REPLACE INTO packages (
  id, slug, name, title, description,
  price_usd, bv_value, price_monthly, bv_per_payment,
  dreamiles_per_payment, pricing_type, payment_mode,
  includes_license, is_active, display_order,
  currency, direct_commission_rate, features
) VALUES (
  'pkg-leader-infinity',
  'leader-infinity',
  'LEADER INFINITY',
  'Leader Infinity',
  'Le niveau ultime pour performer sans limite.',
  1499, 800, 149, 90,
  198, 'one_time', 'subscription',
  1, 1, 50,
  'USD', 0.10,
  '[
    "LEADER — Club privé LEADER",
    "LEADER — Campus & Will Be Coaching",
    "LEADER — Université de l''IA",
    "LEADER — Ressources du Club élargies",
    "LEADER — STARS : accès complet",
    "LEADER — SYNEX : accès illimité",
    "LEADER — KRONEX : accès illimité",
    "LEADER — LYRA : accès illimité",
    "LEADER — WILL BE IMMO",
    "LEADER — ENTREPRENDRE",
    "LEADER — Univers complet LEADER",
    "LEADER — Accès au plan de rémunération",
    "EZRA ELITE INCLUS — Jusqu''à 8 signaux de trading par semaine",
    "EZRA ELITE INCLUS — MindX Academy tous niveaux",
    "EZRA ELITE INCLUS — OptiMax, Risk Management Pro, DynamIX complets",
    "EZRA ELITE INCLUS — AI Ezra, Lexi Coach, Mentorat",
    "LUXIA SIGNATURE INCLUS — Conciergerie, ÉLAN, EVENTS, LEADX",
    "LUXIA SIGNATURE INCLUS — DreamWelcome, DreamPass Signature, Expériences VIP",
    "IDÉAL POUR — Le niveau ultime — accès illimité à tout l''écosystème LEADER"
  ]'
);
