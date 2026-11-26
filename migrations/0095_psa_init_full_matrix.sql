-- Migration 0095 : Initialisation complète de la matrice package_service_access
-- Insère toutes les combinaisons manquantes (package × service) avec is_enabled = 0
-- N'écrase aucune entrée existante (INSERT OR IGNORE)
-- Périmètre : tous les packages non supprimés × tous les services non inactifs

INSERT OR IGNORE INTO package_service_access (package_id, service_id, is_enabled, updated_at, updated_by)
SELECT p.id, s.id, 0, datetime('now'), 'system_init_0095'
FROM packages p
CROSS JOIN services s
WHERE p.deleted_at IS NULL
  AND s.status != 'inactive';
