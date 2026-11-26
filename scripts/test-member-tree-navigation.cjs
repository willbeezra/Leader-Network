const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const memberApp = fs.readFileSync(path.join(root, 'public/static/member-app.js'), 'utf8');
const membersRoute = fs.readFileSync(path.join(root, 'src/routes/members.ts'), 'utf8');

// Vue classique : la largeur réelle reste scrollable dans les deux sens et le
// viewport démarre au centre, sans débordement gauche inaccessible.
assert.match(memberApp, /id=\\"member-classic-scroll\\"[^\n]+overflow-x-auto/);
assert.match(memberApp, /style=\\"width:max-content;min-width:100%;\\"/);
assert.match(memberApp, /scrollLeft = Math\.max\(0, \(t\.scrollWidth - t\.clientWidth\) \/ 2\)/);

// Vue SVG : ajustement automatique à l'écran, zoom arrière suffisant et bouton dédié.
assert.match(memberApp, /function svgFit\(/);
assert.match(memberApp, /Math\.max\(\.05, Math\.min\(\(n\.clientWidth - 24\) \/ r/);
assert.match(memberApp, /requestAnimationFrame\(\(\) => svgFit\("member-tree"\)\)/);
assert.match(memberApp, /onclick=\\"svgFit\('/);
assert.match(memberApp, />Ajuster<\/button>/);

// Les cartes SVG ouvrent le sous-arbre ; les nœuds en limite rechargent 12 niveaux.
assert.match(memberApp, /class=\\"svg-node-member\\" role=\\"button\\"/);
assert.match(memberApp, /onclick=\\"if\(!window\._svgPZ\['member-tree'\]\?\.dragged\)svgNavigateTo\('/);
assert.match(memberApp, /dragged: !1/);
assert.match(memberApp, /Math\.abs\(e\.clientX - d\) \+ Math\.abs\(e\.clientY - o\) > 3/);
assert.match(memberApp, /function svgNavigationControls\(\)/);
assert.match(memberApp, /function svgGoBack\(\)/);
assert.match(memberApp, /function svgGoHome\(\)/);
assert.match(memberApp, /api\("GET", "\/members\/tree\?depth=12&root=" \+ e\)/);
assert.match(memberApp, /_svgNavStack\.push\(\{ tree: _fullTree, focus: _classicFocus \}\)/);

// Le serveur borne chaque chargement pour protéger D1 ; la navigation progressive
// permet d'atteindre les profondeurs suivantes sans charger tout l'arbre d'un coup.
assert.match(membersRoute, /Math\.min\(Math\.max\(parseInt\(depthParam\) \|\| 5, 1\), 12\)/);
assert.match(memberApp, /Math\.min\(treeMaxDepth\(e\), 5\)/);

console.log('Member binary tree navigation: PASS');
