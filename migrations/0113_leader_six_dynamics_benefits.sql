-- Align included benefits with the owner's six-dynamics comparison table.
-- Only package.features and INFINITY's Entreprendre service permission change.
-- Prices, BV, monthly terms, entitlements, existing orders and commissions stay intact.
CREATE TRIGGER IF NOT EXISTS leader_six_dynamics_cutover_guard
AFTER INSERT ON system_config
WHEN NEW.key = 'leader_six_dynamics_catalog_updated_at'
BEGIN
  SELECT RAISE(ABORT, 'Unexpected Leader benefits catalogue state') WHERE
    (SELECT COUNT(*) FROM packages WHERE id IN (
      'pkg-leader-start-v2','pkg-leader-access-v2','pkg-leader-essentiel-v2',
      'pkg-leader-prestige-v2','pkg-leader-infinity-v2'
    ) AND is_active=1 AND category_id='cat-leader' AND payment_mode='subscription'
      AND pricing_type='one_time' AND json_valid(features)=1
      AND instr(features, 'DÉVELOPPER — LYRA ')>0
      AND instr(features, 'CRÉER — SPARK')>0
      AND (id='pkg-leader-access-v2' OR instr(features, 'PARTAGER — ')>0)) != 5
    OR (SELECT COUNT(*) FROM package_service_access psa JOIN services s ON s.id=psa.service_id
        WHERE psa.package_id='pkg-leader-infinity-v2' AND s.slug='entreprendre'
          AND psa.is_enabled=1) != 1
    OR instr((SELECT features FROM packages WHERE id='pkg-leader-start-v2'),
        'PARTAGER — Communauté LEADER, experts, Will Be Call (après activation de la licence)')=0
    OR instr((SELECT features FROM packages WHERE id='pkg-leader-essentiel-v2'),
        'PARTAGER — Mentorat en live, éducation financière en live')=0
    OR instr((SELECT features FROM packages WHERE id='pkg-leader-infinity-v2'),
        'COMPRENDRE — Certifications Will Be Coaching et Université de l’IA')=0;

  UPDATE packages SET features=replace(features,
    'DÉVELOPPER — LYRA ', 'DÉVELOPPER — STARS : LYRA ')
  WHERE id IN ('pkg-leader-start-v2','pkg-leader-access-v2',
    'pkg-leader-essentiel-v2','pkg-leader-prestige-v2','pkg-leader-infinity-v2');

  UPDATE packages SET features=replace(features,
    'PARTAGER — Communauté LEADER, experts, Will Be Call (après activation de la licence)',
    'PARTAGER — Communauté LEADER (plusieurs milliers de membres), experts dans plusieurs domaines, Will Be Call (accessible après activation de la licence)')
  WHERE id='pkg-leader-start-v2';

  UPDATE packages SET features=replace(features,
    'PARTAGER — Mentorat en live, éducation financière en live',
    'PARTAGER — Sessions de mentorat en live, éducation financière en live')
  WHERE id='pkg-leader-essentiel-v2';

  UPDATE packages SET features=replace(features,
    'COMPRENDRE — Campus Illimité, plateforme Will Be Coaching, Université de l’IA : tout l’écosystème IA',
    'COMPRENDRE — Campus Illimité, Will Be Coaching : la plateforme, Université de l’IA : tout l’écosystème IA')
  WHERE id='pkg-leader-essentiel-v2';

  UPDATE packages SET features=replace(features,
    'COMPRENDRE — Ressources Will Be Coaching, Université de l’IA : parcours et spécialisations',
    'COMPRENDRE — Will Be Coaching : les ressources, Université de l’IA : parcours et spécialisations')
  WHERE id='pkg-leader-prestige-v2';

  UPDATE packages SET features=replace(features,
    'COMPRENDRE — Certifications Will Be Coaching et Université de l’IA',
    'COMPRENDRE — Will Be Coaching : les certifications, Université de l’IA : Certification')
  WHERE id='pkg-leader-infinity-v2';

  UPDATE packages SET features=replace(features,
    'CRÉER — EZRA : coaching de groupe privilégié, mentorat, sessions prioritaires, ressources premium',
    'CRÉER — EZRA : coaching de groupe privilégié, accès au groupe de mentorat, accès prioritaire aux sessions, ressources premium')
  WHERE id='pkg-leader-infinity-v2';

  UPDATE package_service_access SET is_enabled=0, updated_at=datetime('now'),
    updated_by='leader_six_dynamics_catalog'
  WHERE package_id='pkg-leader-infinity-v2'
    AND service_id=(SELECT id FROM services WHERE slug='entreprendre');
END;

-- INSERT and all benefit changes are atomic; reruns do not repeat them.
INSERT OR IGNORE INTO system_config (key,value)
VALUES ('leader_six_dynamics_catalog_updated_at',datetime('now'));
DROP TRIGGER IF EXISTS leader_six_dynamics_cutover_guard;
