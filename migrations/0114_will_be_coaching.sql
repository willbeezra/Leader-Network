-- Will Be Coaching: fixed EUR checkout, separately recorded from USD accounting.
-- price_usd/amount_usd remain zero for these purchases: never report EUR as USD.
-- Commissions explicitly use the numeric EUR price as their USD calculation base,
-- per owner instruction (e.g. EUR 1000 * 10% = USD 100).
ALTER TABLE packages ADD COLUMN price_eur REAL;
ALTER TABLE package_orders ADD COLUMN amount_eur REAL;
ALTER TABLE package_orders ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';
ALTER TABLE package_orders ADD COLUMN activated_at TEXT;

INSERT OR IGNORE INTO package_categories (id,name,description,icon,is_active,display_order,tag)
VALUES ('cat-will-be-coaching','Will Be Coaching','Neuf packages à paiement unique, accès 36 mois','fa-graduation-cap',1,2,'36 mois');

INSERT OR IGNORE INTO packages
  (id,slug,name,title,description,price_usd,price_eur,bv_value,price_monthly,bv_per_payment,
   dreamiles_per_payment,dreamiles_rate,pricing_type,payment_mode,includes_license,is_active,
   display_order,category_id,currency,direct_commission_rate,features,leader_entitlements,
   duration_years,duration_value,duration_unit,type)
SELECT 'pkg-wbc-'||v.price, 'will-be-coaching-'||v.price,
       'Will Be Coaching '||v.tier||' — '||v.price||' €', v.tier,
       'Paiement unique en euros. Niveau LEADER '||v.tier||' inclus pendant 36 mois dès activation.',
       0,v.price,v.bv,0,0,0,source.dreamiles_rate,'one_time','one_time',0,0,
       v.price,'cat-will-be-coaching','EUR',source.direct_commission_rate,
       CASE WHEN v.tier='INFINITY' THEN json_insert(source.features,'$[#]','PARTAGER — ENTREPRENDRE inclus avec Will Be Coaching INFINITY') ELSE source.features END,
       source.leader_entitlements,3,36,'months','Production'
FROM (SELECT column1 AS price,column2 AS tier,column3 AS bv,column4 AS source_id
      FROM (VALUES (1000,'START',1110,'pkg-leader-start-v2'),
                   (1500,'START',1110,'pkg-leader-start-v2'),
                   (2000,'ACCESS',1900,'pkg-leader-access-v2'),
                   (2500,'ESSENTIEL',3420,'pkg-leader-essentiel-v2'),
                   (3000,'ESSENTIEL',3420,'pkg-leader-essentiel-v2'),
                   (3500,'PRESTIGE',3740,'pkg-leader-prestige-v2'),
                   (4000,'PRESTIGE',3740,'pkg-leader-prestige-v2'),
                   (4500,'INFINITY',4040,'pkg-leader-infinity-v2'),
                   (5000,'INFINITY',4040,'pkg-leader-infinity-v2'))) v
JOIN packages source ON source.id=v.source_id;

-- Reuse the current access matrix, leaving every standard LEADER row untouched.
INSERT OR IGNORE INTO package_service_access (package_id,service_id,is_enabled)
SELECT 'pkg-wbc-'||v.price, psa.service_id,psa.is_enabled
FROM (SELECT column1 AS price,column2 AS source_id
      FROM (VALUES (1000,'pkg-leader-start-v2'),(1500,'pkg-leader-start-v2'),
                   (2000,'pkg-leader-access-v2'),(2500,'pkg-leader-essentiel-v2'),
                   (3000,'pkg-leader-essentiel-v2'),(3500,'pkg-leader-prestige-v2'),
                   (4000,'pkg-leader-prestige-v2'),(4500,'pkg-leader-infinity-v2'),
                   (5000,'pkg-leader-infinity-v2'))) v
JOIN package_service_access psa ON psa.package_id=v.source_id;
INSERT OR IGNORE INTO package_service_access (package_id,service_id,is_enabled)
SELECT p.id,s.id,1 FROM packages p JOIN services s ON s.slug='entreprendre'
WHERE p.id IN ('pkg-wbc-4500','pkg-wbc-5000');
UPDATE package_service_access SET is_enabled=1
WHERE package_id IN ('pkg-wbc-4500','pkg-wbc-5000')
  AND service_id=(SELECT id FROM services WHERE slug='entreprendre');
