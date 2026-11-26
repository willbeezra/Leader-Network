import {readFileSync} from 'node:fs';
export function migrate(db){
 db.exec(readFileSync('migrations/0001_initial_schema.sql','utf8'));
 db.exec(`ALTER TABLE members ADD COLUMN account_status TEXT DEFAULT 'active';
 ALTER TABLE members ADD COLUMN legacy_password_notice_pending INTEGER DEFAULT 1;
 ALTER TABLE members ADD COLUMN last_login_ip TEXT;
 ALTER TABLE members ADD COLUMN last_login_at TEXT;
 CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
 `);
 db.exec(readFileSync('migrations/0038_admin_roles_system.sql','utf8'));
 db.exec(readFileSync('migrations/0016_admin_audit_log.sql','utf8'));
 db.exec(readFileSync('migrations/0063_email_system.sql','utf8'));
 for(const name of ['0142_admin_mass_email','0143_admin_mass_email_hardening','0144_admin_mass_email_delivery_resilience']) db.exec(readFileSync('migrations/'+name+'.sql','utf8'));
 const sso=readFileSync('migrations/0146_finstrategia_sso.sql','utf8');
 for(const statement of sso.match(/CREATE TABLE (?:IF NOT EXISTS )?finstrategia_sso_[\s\S]*?;/g)||[]) db.exec(statement);
 db.exec(readFileSync('migrations/0147_finstrategia_browser_sessions.sql','utf8'));
 db.exec(readFileSync('migrations/0149_finstrategia_sso_return_context.sql','utf8'));
 db.exec(readFileSync('migrations/0155_secure_password_recovery.sql','utf8'));
 db.exec('PRAGMA foreign_keys=ON');
}
