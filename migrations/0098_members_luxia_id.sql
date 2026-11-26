-- Migration 0098 : Ajout colonne luxia_member_id pour tracking cross-system Luxia ↔ Leader Network
-- Permet d'identifier un membre LN créé automatiquement depuis Luxia

ALTER TABLE members ADD COLUMN luxia_member_id TEXT DEFAULT NULL;

-- Index pour lookup rapide par luxia_member_id
CREATE INDEX IF NOT EXISTS idx_members_luxia_id ON members(luxia_member_id) WHERE luxia_member_id IS NOT NULL;

-- Marquer les membres créés automatiquement via sync Luxia
-- registration_method = 'luxia_sync' (déjà géré dans le code)
