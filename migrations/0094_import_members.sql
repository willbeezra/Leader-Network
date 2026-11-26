-- ============================================================
-- Migration 0094 — Import membres (stub pour déploiement)
-- Les données réelles sont gérées via la DB de production
-- séparée (leader-network-production).
-- Cette migration est un placeholder pour le pipeline hosted.
-- ============================================================

-- Enregistrer la migration
INSERT OR IGNORE INTO d1_migrations (name, applied_at) 
VALUES ('0094_import_members', datetime('now'));
