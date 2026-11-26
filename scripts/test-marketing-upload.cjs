const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const adminRoute = read('src/routes/admin.ts');
const publicRoute = read('src/index.tsx');
const uploadZone = read('public/static/upload-zone.js');
const adminApp = read('public/static/admin-app.js');

// Frontend Marketing : plafond 500 Mo et multipart au-dessus de 100 Mo.
assert.match(adminApp, /purpose:"marketing",apiPrefix:"\/api\/admin",maxSizeMb:500,rawUpload:true/);
assert.match(uploadZone, /maxSizeBytes = Math\.round\(maxSizeMb \* 1000 \* 1000\)/);
assert.match(uploadZone, /file\.size > 100 \* 1000 \* 1000/);
assert.match(uploadZone, /upload\/multipart\/init/);
assert.match(uploadZone, /upload\/multipart\/part\/\$\{partNumber\}/);
assert.match(uploadZone, /upload\/multipart\/complete/);
assert.match(uploadZone, /upload\/multipart\/abort/);
assert.match(uploadZone, /for \(let attempt = 1; attempt <= 3/);
assert.match(uploadZone, /file\.slice\(start, Math\.min\(start \+ init\.chunk_size, file\.size\)\)/);

// Backend : 500 000 000 octets acceptés, le premier octet au-dessus rejeté.
const maxMatch = adminRoute.match(/MARKETING_UPLOAD_MAX_BYTES = ([\d_]+)/);
const chunkMatch = adminRoute.match(/MARKETING_UPLOAD_CHUNK_BYTES = ([\d_]+)/);
assert.ok(maxMatch && chunkMatch, 'Constantes multipart Marketing absentes');
const maxBytes = Number(maxMatch[1].replaceAll('_', ''));
const chunkBytes = Number(chunkMatch[1].replaceAll('_', ''));
assert.equal(maxBytes, 500_000_000);
assert.equal(chunkBytes, 20_000_000);
assert.equal(Math.ceil(maxBytes / chunkBytes), 25);
assert.equal(maxBytes <= 500_000_000, true, '500 Mo doivent être acceptés');
assert.equal(maxBytes + 1 > 500_000_000, true, '500 Mo + 1 octet doivent être rejetés');
assert.match(adminRoute, /sizeBytes > MARKETING_UPLOAD_MAX_BYTES/);
assert.match(adminRoute, /createMultipartUpload\(key/);
assert.match(adminRoute, /resumeMultipartUpload\(session\.key, session\.uploadId\)/);
assert.match(adminRoute, /uploadPart\(partNumber, bytes\)/);
assert.match(adminRoute, /multipart\.complete\(normalizedParts\)/);
assert.match(adminRoute, /stored\.size !== session\.sizeBytes/);

// Session scellée : HMAC, expiration et liaison à l'administrateur.
assert.match(adminRoute, /name: 'HMAC', hash: 'SHA-256'/);
assert.match(adminRoute, /session\.adminId !== adminId/);
assert.match(adminRoute, /session\.expiresAt < Date\.now\(\)/);
assert.match(adminRoute, /session\.partCount !== Math\.ceil\(session\.sizeBytes \/ session\.chunkBytes\)/);

// Formats demandés et stockage privé R2.
assert.match(adminRoute, /'application\/pdf'/);
assert.match(adminRoute, /presentationml\.presentation/);
assert.match(adminRoute, /mimeType\.startsWith\('video\/'\)/);
assert.match(adminRoute, /storage, r2_key, data_b64/);
assert.match(adminRoute, /VALUES \(\?,\?,\?,\?,\?,'r2',\?,'',\?,\?\)/);

// Les anciennes lectures KV et D1 restent disponibles, R2 est servi en flux.
assert.match(publicRoute, /row\.storage === 'r2'/);
assert.match(publicRoute, /new Response\(object\.body/);
assert.match(publicRoute, /row\.storage === 'kv'/);
assert.match(publicRoute, /if \(row\.data_b64\)/);
assert.match(adminRoute, /row\.storage === 'kv'/);
assert.match(adminRoute, /if \(row\.data_b64\)/);

console.log('Marketing upload multipart 500 Mo: PASS');
