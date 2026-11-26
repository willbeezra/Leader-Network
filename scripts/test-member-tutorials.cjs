const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const tutorials = fs.readFileSync(path.join(root, 'public/static/member-tutorials.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.tsx'), 'utf8');
const syntaxCheck = fs.readFileSync(path.join(root, 'scripts/check-js-syntax.cjs'), 'utf8');
const captureScript = fs.readFileSync(path.join(root, 'scripts/capture-member-tutorials.cjs'), 'utf8');

// Chargement et points d'entrée.
assert.match(index, /member-tutorials\.js\?v=20261024-v3/);
assert.match(tutorials, /id = 'member-tutorial-launcher'/);
assert.match(tutorials, /<span>Tutoriels<\/span>/);
assert.match(tutorials, /id = 'member-context-help-btn'/);
assert.match(tutorials, /window\.openTutorialCenter = openTutorialCenter/);
assert.match(syntaxCheck, /public\/static\/member-tutorials\.js/);

// Le bouton principal est placé dynamiquement à côté du sélecteur Français.
assert.match(tutorials, /getElementById\('i18n-lang-selector'\)/);
assert.match(tutorials, /20 \+ languageSelector\.offsetWidth \+ 10/);
assert.match(tutorials, /@media\(max-width:760px\)/);

// Couverture des parcours demandés.
const requiredTutorials = [
  'dashboard', 'registration', 'profile-security', 'kyc', 'packages', 'license',
  'wallet-topup', 'withdrawal', 'transactions', 'team-tree', 'bv', 'commissions',
  'services', 'campus', 'marketing', 'support',
];
for (const id of requiredTutorials) {
  assert.match(tutorials, new RegExp(`id: '${id}'`), `Tutoriel manquant: ${id}`);
  const imagePath = path.join(root, 'public/static/tutorials', `${id}.webp`);
  assert.ok(fs.existsSync(imagePath), `Capture manquante: ${id}.webp`);
  assert.ok(fs.statSync(imagePath).size > 5_000, `Capture vide ou invalide: ${id}.webp`);
}
const visualFiles = fs.readdirSync(path.join(root, 'public/static/tutorials')).filter(name => name.endsWith('.webp'));
assert.ok(visualFiles.length >= 22, `Seulement ${visualFiles.length} captures disponibles`);
for (let step = 1; step <= 6; step += 1) {
  const filename = `withdrawal-step-${step}.webp`;
  assert.ok(visualFiles.includes(filename), `Capture Retrait manquante: ${filename}`);
  assert.ok(fs.statSync(path.join(root, 'public/static/tutorials', filename)).size > 5_000, `Capture Retrait invalide: ${filename}`);
}
assert.match(tutorials, /const visualCaptions =/);
assert.match(tutorials, /id = 'mtut-lightbox'/);
assert.match(tutorials, /function openTutorialImage/);
assert.match(tutorials, /function moveTutorialImage/);
assert.match(tutorials, /data-image-index/);
assert.match(tutorials, /mtut-step-visual/);
assert.match(tutorials, /Capture de l’étape/);
assert.match(tutorials, /withdrawal-step-6\.webp/);
assert.match(captureScript, /Cette capture n’effectue aucun retrait/);
assert.doesNotMatch(captureScript, /click\(.*doWithdrawConfirm/);
assert.match(tutorials, /loading="lazy"/);

// Navigation directe uniquement vers les pages existantes, sans mutation API.
for (const page of ['dashboard', 'profile', 'kyc', 'packages', 'license', 'wallet', 'withdraw', 'transactions', 'team', 'bv', 'commissions', 'services', 'marketing', 'support']) {
  assert.match(tutorials, new RegExp(`page: '${page}'`), `Destination manquante: ${page}`);
}
assert.match(tutorials, /showPage\(item\.page\)/);
assert.doesNotMatch(tutorials, /\bapi\s*\(/);
assert.doesNotMatch(tutorials, /fetch\s*\(\s*['"`]\/api\//);

// Recherche, progression locale, sécurité et fermeture accessible.
assert.match(tutorials, /leader_member_tutorials_completed_v1/);
assert.match(tutorials, /localStorage\.setItem\(STORAGE_KEY/);
assert.match(tutorials, /filteredTutorials\(\)/);
assert.match(tutorials, /event\.key === 'Escape'/);
assert.match(tutorials, /event\.key === 'ArrowLeft'/);
assert.match(tutorials, /event\.key === 'ArrowRight'/);
assert.match(tutorials, /aria-modal/);
assert.match(tutorials, /Ne communiquez jamais votre PIN/);
assert.match(tutorials, /Le solde total peut être supérieur : seul le montant retirable indiqué finance la demande/);

console.log('Member tutorial center: PASS');
