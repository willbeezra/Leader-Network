const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const memberApp = fs.readFileSync(path.join(root, 'public/static/member-app.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.tsx'), 'utf8');

// Campus ne doit plus apparaître dans le menu membre : l'accès passe par Services.
assert.doesNotMatch(index, /onclick="showPage\('campus'\);closeSidebar\(\)"[^>]*data-page="campus"/);
assert.match(memberApp, /const isCampus = s\.slug === 'campus'/);
assert.match(memberApp, /isCampus && isAccessible[\s\S]{0,180}onclick="showPage\(\\'campus\\'\)"/);
assert.match(memberApp, /\(isEzra \|\| isCampus \|\| isFinstrategia\) && isAccessible \? 'button' : 'div'/);
assert.match(memberApp, /href \|\| isEzra \|\| isCampus/);

// La page Campus existante reste l'unique destination.
assert.match(memberApp, /campus: showCampusPage/);
assert.doesNotMatch(memberApp, /isCampus[\s\S]{0,250}openServiceIframe/);

console.log('Campus accessible from Services only: PASS');
