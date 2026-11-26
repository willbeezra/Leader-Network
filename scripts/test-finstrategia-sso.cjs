const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const route = read('src/routes/finstrategia-sso.ts');
const lib = read('src/lib/finstrategia-sso.ts');
const migration = read('migrations/0146_finstrategia_sso.sql');
const browserMigration = read('migrations/0147_finstrategia_browser_sessions.sql');
const returnMigration = read('migrations/0149_finstrategia_sso_return_context.sql');
const memberApp = read('public/static/member-app.js');
const index = read('src/index.tsx');
const types = read('src/types/index.ts');
const wrangler = read('wrangler.jsonc');

// Contrat : code opaque 256 bits, 90 secondes, stockage du hash uniquement.
assert.match(lib, /new Uint8Array\(32\)/);
assert.match(route, /configuredNumber\(c\.env\.FINSTRATEGIA_SSO_CODE_TTL_SECONDS, 90, 60, 120\)/);
assert.match(migration, /code_hash TEXT NOT NULL UNIQUE/);
assert.doesNotMatch(migration, /\bcode\s+TEXT\b/i);

// Consommation atomique et anti-rejeu.
assert.match(route, /UPDATE finstrategia_sso_codes[\s\S]*consumed_at IS NULL AND expires_at>\?[\s\S]*RETURNING id,member_id,request_id/);
assert.match(migration, /jti TEXT PRIMARY KEY/);
assert.match(lib, /PARTNER_ASSERTION_REPLAYED/);

// ES256/JWKS strict : aucun fallback HMAC ou algorithme fourni par l'appelant.
assert.match(lib, /header\?\.alg !== 'ES256'/);
assert.match(lib, /kty === 'EC'/);
assert.match(lib, /crv === 'P-256'/);
assert.match(lib, /redirect: 'manual'/);
assert.match(lib, /response\.status >= 300 && response\.status < 400/);
assert.match(lib, /claims\.iss !== issuer/);
assert.match(lib, /audienceMatches\(claims\.aud, expectedAudience\)/);

// state vient de FINSTRATEGIA, passe par la route GET dédiée et est renvoyé inchangé.
assert.match(route, /finstrategiaSSO\.get\('\/sso\/authorize'/);
assert.match(route, /c\.req\.query\('finstrategia_sso_state'\)/);
assert.match(route, /return c\.redirect\(authorization\.callbackUrl, 302\)/);
assert.match(route, /callback\.searchParams\.set\('state', state\)/);
assert.match(memberApp, /finstrategia_sso_state/);
assert.match(memberApp, /beginFinstrategiaSSO/);
assert.match(memberApp, /resumeFinstrategiaSSO/);
assert.match(memberApp, /finstrategia_sso_complete/);
assert.match(memberApp, /finstrategia:ready/);
assert.match(memberApp, /finstrategia:sso-required/);
assert.match(memberApp, /storage-access; fullscreen/);
assert.match(memberApp, /event\.origin !== 'https:\/\/finstrategia\.com'/);
assert.match(memberApp, /parsed\.pathname !== '\/api\/v1\/sso\/leader\/start'/);
assert.doesNotMatch(route, /generateState/);

// Réponses : LEADER est l'IdP signé. Pour un compte actif et un email valide,
// email_verified reste un booléen JSON strict, y compris en impersonation.
assert.match(route, /email_verified: snapshot\.emailVerified/);
assert.match(route, /account_status: snapshot\.accountStatus/);
assert.match(lib, /emailVerified: accountStatus === 'active' &&/);
assert.doesNotMatch(route, /email_verified:\s*(?:1|'true'|"true"|'1'|"1"|null)/);
assert.doesNotMatch(route, /MEMBER_EMAIL_UNVERIFIED|Vérifiez votre adresse email|requireVerifiedEmailOrSend/);
assert.match(route, /checked_at: now/);
assert.match(lib, /new Date\(timestamp \* 1000\)\.toISOString\(\)/);
assert.match(lib, /Math\.floor\(Date\.now\(\) \/ 1000\)/);

// Le SSO vérifie strictement le plan et les bornes temporelles avant d'émettre
// un code, sans jamais écraser les activations Stripe/manuelles.
assert.match(lib, /SELECT id,status,starts_at,expires_at,payment_method,created_at\s+FROM finstrategia_licenses/);
assert.match(lib, /license\.plan_code !== expectedPlanCode \|\| license\.status !== 'active'/);
assert.match(lib, /startsAt !== null && startsAt <= now && expiresAt !== null && expiresAt > now/);
assert.match(route, /FINSTRATEGIA_LICENSE_REQUIRED/);
assert.match(route, /Licence FINSTRATEGIA requise/);
assert.match(route, /isActiveFinstrategiaLicense\(snapshot\.license, c\.env\.FINSTRATEGIA_SSO_PLAN_CODE\)/);
assert.ok(route.indexOf('FINSTRATEGIA_LICENSE_REQUIRED') < route.indexOf('INSERT INTO finstrategia_sso_codes'));
assert.doesNotMatch(route, /(?:INSERT INTO|UPDATE|DELETE FROM) finstrategia_licenses/i);
assert.doesNotMatch(lib, /(?:INSERT INTO|UPDATE|DELETE FROM) finstrategia_licenses/i);
assert.match(migration, /payment_method[\s\S]*SELECT[\s\S]*payment_method/);

// La session navigateur est HttpOnly, la reprise est serveur et l'impersonation conserve le membre ciblé.
assert.match(route, /__Host-leader_finstrategia_sso/);
assert.match(route, /httpOnly: true/);
assert.match(route, /sameSite: 'Lax'/);
assert.match(route, /impersonated_by/);
assert.doesNotMatch(route, /MEMBER_IMPERSONATION_FORBIDDEN/);
assert.match(route, /finstrategia_sso_pending_authorizations/);
assert.match(memberApp, /syncFinstrategiaBrowserSession/);
assert.match(memberApp, /\/api\/integrations\/finstrategia\/sso\/resume/);
assert.match(index, /finstrategia_sso_state/);
assert.match(index, /startsWith\('\/api\/integrations\/finstrategia\/'\)\) return next\(\)/);
assert.match(index, /app\.route\('\/api\/integrations\/finstrategia', finstrategiaSSO\)/);

// Les bindings sont documentés et l'activation reste fail-closed par défaut.
assert.match(types, /FINSTRATEGIA_SSO_JWKS_URL/);
assert.match(types, /FINSTRATEGIA_LICENSE_STATUS_AUDIENCE/);
assert.match(wrangler, /"FINSTRATEGIA_SSO_ENABLED": "true"/);
assert.match(browserMigration, /CREATE TABLE IF NOT EXISTS finstrategia_sso_browser_sessions/);
assert.match(browserMigration, /CREATE TABLE IF NOT EXISTS finstrategia_sso_pending_authorizations/);
assert.doesNotMatch(browserMigration, /finstrategia_licenses/);
assert.match(returnMigration, /CREATE TABLE IF NOT EXISTS finstrategia_sso_return_contexts/);
assert.match(returnMigration, /browser_session_id TEXT NOT NULL/);
assert.match(returnMigration, /impersonated_by TEXT/);
assert.match(returnMigration, /return_path TEXT NOT NULL/);
assert.doesNotMatch(returnMigration, /impersonate_token|jwt|finstrategia_licenses/i);

// L'identité est toujours celle du membre de la session, jamais celle de l'admin.
assert.match(route, /memberId = browserSession\.member_id/);
assert.doesNotMatch(route, /admin_users[\s\S]*email_verified/);

// Retour final dédié : contexte serveur court, restauration sans token dans l'URL,
// nettoyage du paramètre avant rechargement unique de l'iframe.
assert.match(route, /finstrategiaSSO\.get\('\/sso\/complete'/);
assert.match(route, /finstrategiaSSO\.post\('\/sso\/return-session'/);
assert.match(route, /createReturnContext\(c, browserSession, requestId\)/);
assert.match(route, /SET completed_at=\?/);
assert.match(route, /finstrategia_sso_complete', '1'/);
assert.match(route, /return c\.redirect\('\/member-view\?finstrategia_sso_complete=1', 302\)/);
assert.doesNotMatch(route, /return_path[\s\S]{0,250}impersonate=/);
assert.match(memberApp, /restoreFinstrategiaReturnSession/);
assert.match(memberApp, /\/api\/integrations\/finstrategia\/sso\/return-session/);
assert.match(memberApp, /removeFinstrategiaQueryParam\('finstrategia_sso_complete'\)/);
assert.match(memberApp, /openFinstrategiaIframe\(appUrl\)/);
assert.match(index, /finstrategia_sso_complete/);
assert.match(index, /\/api\/integrations\/finstrategia\/sso\/complete/);
const completeRoute = route.slice(route.indexOf("finstrategiaSSO.get('/sso/complete'"), route.indexOf("finstrategiaSSO.post('/sso/logout'"));
assert.doesNotMatch(completeRoute, /generateOpaqueCode|INSERT INTO finstrategia_sso_codes|issueSsoAuthorization/);

console.log('FINSTRATEGIA SSO security and integration contract: PASS');
