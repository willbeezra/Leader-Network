-- Liste explicite des packages validés qui qualifient un direct pour chaque titre.
-- Aucune présélection implicite : les 11 listes se règlent dans Config MLM.
-- Les titres, commandes, commissions et volumes existants restent inchangés.
CREATE TABLE IF NOT EXISTS rank_eligible_packages (
  rank_name TEXT NOT NULL REFERENCES rank_config(rank_name),
  package_id TEXT NOT NULL REFERENCES packages(id),
  PRIMARY KEY (rank_name, package_id)
);
CREATE INDEX IF NOT EXISTS idx_rank_eligible_packages_package ON rank_eligible_packages(package_id);
