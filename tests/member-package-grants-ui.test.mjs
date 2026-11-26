import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync('public/static/member-app.js','utf8');
const begin=source.indexOf('async function renderSubscription(el)');
const end=source.indexOf('async function renderSavedCard(el)',begin);
const renderSource=source.slice(begin,end);
const base={id:'grant',package_id:'pkg-leader-prestige-v2',pkg_name:'LEADER Prestige',source_package_id:'pkg-leader-prestige-v2',source_entitlements:'{}',funding_source:'admin_grant',coverage_ends_at:'2029-07-17T05:08:00Z',access_status:'active',last_renewal:null,price_monthly:0,created_at:'2026-07-17T05:08:00Z'};
async function render(sub) {
 const context={api:async()=>({subscriptions:[sub],history:[],brokers:{}}),window:{},Date};
 runInNewContext(renderSource,context);
 const el={innerHTML:''};await context.renderSubscription(el);return el.innerHTML;
}
test('offered LEADER access has no billing or card-management call to action',async()=>{
 const html=await render(base);
 assert.match(html,/Accès offert par l’administration/);
 assert.match(html,/Aucun prélèvement ni renouvellement automatique/);
 assert.doesNotMatch(html,/\$\/mois|Carte bancaire de secours|Gérer ma carte|Comment fonctionne le prélèvement mensuel/);
 assert.match(html,/Ouvrir Synex Libre/);
});
test('offered WBC respects its level rights and is not labelled paid WBC coverage',async()=>{
 const html=await render({...base,source_package_id:'pkg-wbc-1000',source_entitlements:'{"synex":false,"kronex":0}'});
 assert.doesNotMatch(html,/Ouvrir Synex Libre|Ouvrir Kronex|Prépayé via/);
 assert.match(html,/Accès offert par l’administration/);
});
test('expired gift asks for support without asking the member to settle a subscription',async()=>{
 const html=await render({...base,access_status:'suspended'});
 assert.match(html,/Votre accès offert est arrivé à échéance/);
 assert.doesNotMatch(html,/régularisez votre abonnement|Gérer ma carte/);
});
test('ordinary paid subscriptions keep their existing billing information',async()=>{
 const html=await render({...base,funding_source:'monthly',price_monthly:99});
 assert.match(html,/99\$\/mois/);
 assert.match(html,/Gérer ma carte/);
});
