-- Plafond de Valorisation & Recommandation PAR commission directe, en USD.
-- 0 désactive le plafond. L'insertion ne modifie aucune commission historique.
INSERT OR IGNORE INTO compensation_config (id, key, value, description)
VALUES ('cfg-vr-per-commission-cap-0119', 'recommendation_cap_usd', '149.90',
        'Plafond USD par commission directe Valorisation & Recommandation (0 = illimite)');
