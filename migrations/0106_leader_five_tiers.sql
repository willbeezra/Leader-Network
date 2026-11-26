-- Nouvelle gamme LEADER : nouvelles identités, aucune réécriture des contrats existants.
-- Les anciennes fiches restent présentes pour les commandes et les renouvellements.
ALTER TABLE packages ADD COLUMN dreamiles_rate REAL NOT NULL DEFAULT 0;
ALTER TABLE packages ADD COLUMN leader_entitlements TEXT DEFAULT NULL;

INSERT OR IGNORE INTO package_categories (id, name, description, icon, is_active, display_order, tag)
VALUES ('cat-leader', 'LEADER — GAMME MENSUELLE', 'Les cinq formules mensuelles LEADER', 'fa-crown', 1, 1, 'leader');

INSERT OR IGNORE INTO packages
  (id, slug, name, title, description, price_usd, bv_value, price_monthly, bv_per_payment,
   dreamiles_per_payment, dreamiles_rate, pricing_type, payment_mode, includes_license,
   is_active, display_order, category_id, currency, direct_commission_rate, features)
VALUES
  ('pkg-leader-start-v2', 'leader-start-v2', 'LEADER START', 'START', 'Découvrir — tout commence ici.', 49, 30, 49, 30,
   49, 1, 'one_time', 'subscription', 0, 1, 10, 'cat-leader', 'USD', 10,
   '["COMPRENDRE — Campus Essentiel","COMPRENDRE — Université de l’IA : Débutant","CRÉER — EZRA : MindX Débutant, Dashboard, Communauté, LexiCount, 4 signaux/semaine","CRÉER — SPARK : accès à la plateforme et formation réseaux sociaux","PRÉSERVER — FINSTRATEGIA : formations et conseils collectifs","DÉVELOPPER — LYRA 100 (max. 100 $/mois)","PROFITER — LUXIA : LEADX Marketplace, ÉLAN, Eventys","PROFITER — Dreamiles : 1 $ = 1 Dreamile","PARTAGER — Communauté LEADER, experts, Will Be Call (après activation de la licence)"]'),
  ('pkg-leader-access-v2', 'leader-access-v2', 'LEADER ACCESS', 'ACCESS', 'Explorer — tout START, avec davantage d’outils.', 199, 100, 99, 50,
   99, 1, 'one_time', 'subscription', 0, 1, 20, 'cat-leader', 'USD', 10,
   '["TOUT START + — Accès aux avantages de START, avec les niveaux chiffrés ACCESS à la place","COMPRENDRE — Campus Plus, Université de l’IA : les outils","CRÉER — EZRA : MindX Intermédiaire, OptiMax, Risk Management Pro, 6 signaux/semaine","CRÉER — SPARK : accès à la plateforme et formation réseaux sociaux","DÉVELOPPER — LYRA 300 (max. 300 $/mois)","PROFITER — Dreamiles : 1 $ = 1 Dreamile"]'),
  ('pkg-leader-essentiel-v2', 'leader-essentiel-v2', 'LEADER ESSENTIEL — nouvelle gamme', 'ESSENTIEL', 'Construire — tout ACCESS, avec de nouveaux services.', 349, 180, 149, 90,
   149, 1, 'one_time', 'subscription', 0, 1, 30, 'cat-leader', 'USD', 10,
   '["TOUT ACCESS + — Accès aux avantages de ACCESS, avec les niveaux chiffrés ESSENTIEL à la place","COMPRENDRE — Campus Illimité, plateforme Will Be Coaching, Université de l’IA : tout l’écosystème IA","CRÉER — EZRA : MindX Avancé, DynamiX, sessions live, coaching de groupe, archives et suivi traders, LEADX Créateur","CRÉER — SPARK : réseaux sociaux, marketing digital, création de contenu, acquisition","PRÉSERVER — FINSTRATEGIA : support dédié","DÉVELOPPER — LYRA 500 (max. 500 $/mois), SYNEX Position (jusqu’à 600 $)","PROFITER — LEADX jusqu’à 10 %, DreamTour, conciergerie (plateforme), 1 Dreamile/$","PARTAGER — Mentorat en live, éducation financière en live"]'),
  ('pkg-leader-prestige-v2', 'leader-prestige-v2', 'LEADER PRESTIGE — nouvelle gamme', 'PRESTIGE', 'Accélérer — tout ESSENTIEL, avec des services renforcés.', 949, 500, 149, 90,
   224, 1.5, 'one_time', 'subscription', 0, 1, 40, 'cat-leader', 'USD', 10,
   '["TOUT ESSENTIEL + — Accès aux avantages de ESSENTIEL, avec les niveaux chiffrés PRESTIGE à la place","COMPRENDRE — Ressources Will Be Coaching, Université de l’IA : parcours et spécialisations","CRÉER — EZRA : AI Ezra, Lexi Coach, 8 signaux/semaine, outils complets, coaching de groupe renforcé","CRÉER — SPARK : conseils marketing, optimisation acquisition","PRÉSERVER — FINSTRATEGIA : groupe privé d’optimisation, accès privilégié aux experts","DÉVELOPPER — LYRA 750 (max. 750 $/mois), SYNEX Développement (jusqu’à 1 000 $), KRONEX 3000","PROFITER — LEADX jusqu’à 20 %, DreamWelcome (illimité), conciergerie personnalisée, assistance voyage, 1,5 Dreamile/$","PARTAGER — Entrepreneuriat en live"]'),
  ('pkg-leader-infinity-v2', 'leader-infinity-v2', 'LEADER INFINITY — nouvelle gamme', 'INFINITY', 'Tout LEADER — tout PRESTIGE, avec les accès les plus élevés.', 1499, 800, 149, 90,
   298, 2, 'one_time', 'subscription', 0, 1, 50, 'cat-leader', 'USD', 10,
   '["TOUT PRESTIGE + — Accès aux avantages de PRESTIGE, avec les niveaux chiffrés INFINITY à la place","COMPRENDRE — Certifications Will Be Coaching et Université de l’IA","CRÉER — EZRA : coaching de groupe privilégié, mentorat, sessions prioritaires, ressources premium","CRÉER — SPARK : accès privilégié, audits et conseils stratégiques, optimisation marketing avancée","PRÉSERVER — FINSTRATEGIA : contact direct avec les experts, accompagnement prioritaire","DÉVELOPPER — LYRA 1000 (max. 1 000 $/mois), SYNEX Pinnacle, SYNEX Influence, KRONEX 6000, Will Be Immo","PROFITER — LEADX jusqu’à 40 %, DreamWelcome (illimité), conciergerie privilégiée, assistance voyage Premium, 2 Dreamiles/$","PARTAGER — Possibilité de s’inscrire aux Mastermind"]');

-- Plafonds structurés : les niveaux chiffrés REMPLACENT ceux des niveaux inférieurs.
-- Ces données sont exposées par /api/members/services aux intégrations métier.
UPDATE packages SET leader_entitlements = CASE id
  WHEN 'pkg-leader-start-v2' THEN '{"tier":"start","rank":1,"lyra_level":100,"lyra_monthly_cap_usd":100,"ezra_signals_weekly":4,"dreamiles_per_usd":1,"campus":"essentiel","mindx":"debutant"}'
  WHEN 'pkg-leader-access-v2' THEN '{"tier":"access","rank":2,"lyra_level":300,"lyra_monthly_cap_usd":300,"ezra_signals_weekly":6,"dreamiles_per_usd":1,"campus":"plus","mindx":"intermediaire"}'
  WHEN 'pkg-leader-essentiel-v2' THEN '{"tier":"essentiel","rank":3,"lyra_level":500,"lyra_monthly_cap_usd":500,"ezra_signals_weekly":6,"dreamiles_per_usd":1,"leadx_discount_cap_pct":10,"synex":"position","synex_cap_usd":600,"campus":"illimite","mindx":"avance"}'
  WHEN 'pkg-leader-prestige-v2' THEN '{"tier":"prestige","rank":4,"lyra_level":750,"lyra_monthly_cap_usd":750,"ezra_signals_weekly":8,"dreamiles_per_usd":1.5,"leadx_discount_cap_pct":20,"synex":"developpement","synex_cap_usd":1000,"kronex":3000,"campus":"illimite","mindx":"avance"}'
  WHEN 'pkg-leader-infinity-v2' THEN '{"tier":"infinity","rank":5,"lyra_level":1000,"lyra_monthly_cap_usd":1000,"ezra_signals_weekly":8,"dreamiles_per_usd":2,"leadx_discount_cap_pct":40,"synex":"pinnacle_influence","kronex":6000,"campus":"illimite","mindx":"avance"}'
END
WHERE id IN ('pkg-leader-start-v2','pkg-leader-access-v2','pkg-leader-essentiel-v2','pkg-leader-prestige-v2','pkg-leader-infinity-v2');

-- Descriptions seules ne suffisent pas : ouvrir les services existants via la matrice.
-- Ne toucher à aucune ligne de la matrice des anciennes offres.
INSERT OR IGNORE INTO package_service_access (package_id, service_id, is_enabled)
SELECT p.id, s.id, 1 FROM packages p CROSS JOIN services s
WHERE p.id IN ('pkg-leader-start-v2','pkg-leader-access-v2','pkg-leader-essentiel-v2','pkg-leader-prestige-v2','pkg-leader-infinity-v2')
  AND s.slug IN ('campus','universite-ia','ezra','spark','finstrategia','stars','luxia','leadx','elan','eventys');
INSERT OR IGNORE INTO package_service_access (package_id, service_id, is_enabled)
SELECT p.id, s.id, 1 FROM packages p CROSS JOIN services s
WHERE p.id IN ('pkg-leader-essentiel-v2','pkg-leader-prestige-v2','pkg-leader-infinity-v2')
  AND s.slug = 'will-be-coaching';
INSERT OR IGNORE INTO package_service_access (package_id, service_id, is_enabled)
SELECT p.id, s.id, 1 FROM packages p CROSS JOIN services s
WHERE p.id = 'pkg-leader-infinity-v2' AND s.slug = 'will-be-immo';
-- Will Be Call est conditionné à la licence : pas d’ouverture automatique par la matrice.

-- Désactivation commerciale uniquement : prix, BV, fonctionnalités et accès historiques intacts.
UPDATE packages SET is_active = 0 WHERE id IN (
  'pkg-ezra-debutant','pkg-ezra-avance','pkg-ezra-expert',
  'pkg-luxia-pass-acces','pkg-luxia-signature',
  'pkg-leader-essentiel','pkg-leader-prestige','pkg-leader-infinity'
);
