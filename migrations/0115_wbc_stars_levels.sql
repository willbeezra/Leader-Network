-- Map the five Will Be Coaching tiers onto the five configured STARS levels.
-- These are independent of LEADER monthly subscriptions and do not grant access
-- before a human-approved activation (the SSO route checks the order dates).
-- Existing STARS starter/business/premium/elite/vip levels are 1/2/3/4/5.
INSERT OR IGNORE INTO system_config (key, value) VALUES
  ('stars_level_pack_will-be-coaching-1000', '1'),
  ('stars_level_pack_will-be-coaching-1500', '1'),
  ('stars_level_pack_will-be-coaching-2000', '2'),
  ('stars_level_pack_will-be-coaching-2500', '3'),
  ('stars_level_pack_will-be-coaching-3000', '3'),
  ('stars_level_pack_will-be-coaching-3500', '4'),
  ('stars_level_pack_will-be-coaching-4000', '4'),
  ('stars_level_pack_will-be-coaching-4500', '5'),
  ('stars_level_pack_will-be-coaching-5000', '5');
