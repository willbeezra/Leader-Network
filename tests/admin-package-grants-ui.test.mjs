import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const source = readFileSync('public/static/admin-package-grants.js', 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function fixture(api) {
  let markup = '', fields = new Map();
  const calls = [], timers = [];
  class Element {
    constructor(id, tag, attrs = '') { this.id=id; this.tag=tag; this.attrs=attrs; this.value=(attrs.match(/value="([^"]*)"/)||[])[1]||''; this.listeners={}; this.dataset={}; this.disabled=false; this._html=''; }
    addEventListener(name, action) { this.listeners[name]=action; }
    set innerHTML(value) { this._html=value; }
    get innerHTML() { return this._html; }
    querySelectorAll(selector) {
      if(selector==='[data-apg-member]') return this.buttons ||= [...this._html.matchAll(/data-apg-member="(\d+)"/g)].map(match=>{const button=new Element('', 'button');button.dataset.apgMember=match[1];return button;});
      return [...fields.values()].filter(element=>['input','select','textarea','button'].includes(element.tag));
    }
  }
  function showModal(value) {
    markup=value; fields=new Map();
    for(const match of value.matchAll(/<(\w+)\b[^>]*?\bid="([^"]+)"([^>]*)>/g)) fields.set(match[2],new Element(match[2],match[1],match[3]));
    for(const match of value.matchAll(/<textarea[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) fields.get(match[1]).value=match[2];
    for(const match of value.matchAll(/<select[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) fields.get(match[1]).value=(match[2].match(/<option value="([^"]+)" selected/)||[])[1]||'';
  }
  const sandbox={window:{},document:{getElementById:id=>fields.get(id)||null},apiAdmin:async(...args)=>{calls.push(plain(args));return api(...args);},showModal,showToast(){},closeModal(){},crypto:webcrypto,setTimeout:action=>{timers.push(action);return timers.length;},clearTimeout(){},Date,Map,_pkgCache:new Map(),_pkgFeaturesToText:features=>features};
  runInNewContext(source,sandbox);
  return {sandbox,calls,field:id=>fields.get('apg-'+id),markup:()=>markup,runTimer:async()=>{const action=timers.pop();timers.length=0;await action();},...sandbox.window};
}
const pkg={id:'pkg-wbc-3500',name:'PRESTIGE <script>bad()</script>',is_active:1,bv_value:700,price_eur:3500};
const member={id:'m-1',unique_id:'username',first_name:'A <img>',last_name:'Member'};
async function completeForm(f) {
  await f.showAdminPackageGrant(pkg.id);
  const search=f.field('search');search.value='username';search.listeners.input.call(search);await f.runTimer();
  const result=f.field('search-results').querySelectorAll('[data-apg-member]')[0];result.listeners.click();
  f.field('bv').value='0';f.field('date').value='2026-07-17T09:08';f.field('reason').value='Attribution offerte';
}
test('zero BV is valid, blank/negative BV and an unselected username are rejected',()=>{
  const f=fixture(async()=>({}));const draft={member,packageId:pkg.id,bv:'0',effectiveAt:'2026-07-17T09:08',reason:'Offert',key:'key'};
  assert.equal(f.adminPackageGrantUI.validateDraft(draft).bv_value,0);
  for(const bv of ['', '-1','Infinity','invalid','1000001','0.001']) assert.throws(()=>f.adminPackageGrantUI.validateDraft({...draft,bv}));
  assert.throws(()=>f.adminPackageGrantUI.validateDraft({...draft,member:null}));
  assert.equal(f.adminPackageGrantUI.displayDate('2026-07-17T05:08:00Z'),'17/07/2026 09:08');
});
test('preview does not grant access; confirmation forwards signed preview and retries the identical request',async()=>{
  let attempts=0;
  const f=fixture(async(method,path,body)=>{
    if(path==='/packages/enriched') return {packages:[pkg]};
    if(path.startsWith('/members?')) return {members:[member]};
    if(path==='/packages/grants/preview') return {member,package:pkg,expires_at:'2029-07-17T05:08:00Z',preview_token:'signed-preview'};
    if(path==='/packages/grants') {attempts++;if(attempts===1) throw {error:'Réponse interrompue'};return {grant:{status:'active'}};}
    throw new Error(path);
  });
  await completeForm(f);
  await f.field('form').listeners.submit({preventDefault(){}});
  assert.equal(f.calls.filter(call=>call[1]==='/packages/grants').length,0);
  assert.match(f.markup(),/0 BV pour le membre et ses uplines/);
  assert.ok(!f.markup().includes('<script>bad()'));
  assert.ok(!f.markup().includes('A <img>'));
  const button=f.field('confirm');
  await button.listeners.click();
  assert.match(f.field('feedback').textContent,/Réponse interrompue/);
  assert.equal(f.field('back').disabled,true);
  await button.listeners.click();
  const writes=f.calls.filter(call=>call[1]==='/packages/grants');
  assert.equal(writes.length,2);
  assert.deepEqual(writes[0][2],writes[1][2]);
  assert.equal(writes[0][2].preview_token,'signed-preview');
  assert.equal(writes[0][2].bv_value,0);
  assert.equal(writes[0][2].effective_at,'2026-07-17T09:08');
  assert.match(f.markup(),/Package attribué/);
});
test('a missing preview token cannot enable confirmation',async()=>{
  const f=fixture(async(method,path)=>path==='/packages/enriched'?{packages:[pkg]}:path.startsWith('/members?')?{members:[member]}:{member,package:pkg});
  await completeForm(f);
  await f.field('form').listeners.submit({preventDefault(){}});
  assert.equal(f.field('confirm'),undefined);
  assert.match(f.field('feedback').textContent,/confirmation valide/);
  assert.equal(f.calls.filter(call=>call[1]==='/packages/grants').length,0);
});
test('double confirmation while awaiting the API sends one write',async()=>{
  let resolve;
  const f=fixture(async(method,path)=>{
    if(path==='/packages/enriched') return {packages:[pkg]};
    if(path.startsWith('/members?')) return {members:[member]};
    if(path==='/packages/grants/preview') return {preview_token:'signed',member,package:pkg};
    return new Promise(done=>{resolve=done;});
  });
  await completeForm(f);await f.field('form').listeners.submit({preventDefault(){}});
  const button=f.field('confirm');const pending=button.listeners.click();await button.listeners.click();
  assert.equal(f.calls.filter(call=>call[1]==='/packages/grants').length,1);
  resolve({grant:{status:'active'}});await pending;
});
test('WBC catalogue is visibly read-only with a separate individual grant action',()=>{
  const f=fixture(async()=>({}));f.sandbox._pkgCache.set(pkg.id,{...pkg,features:'Avantage <test>'});
  f.showLockedWbcCatalogue(pkg.id);
  assert.match(f.markup(),/lecture seule/);
  assert.match(f.markup(),/readonly aria-readonly="true"/);
  assert.match(f.markup(),/Attribuer à un membre/);
  assert.doesNotMatch(f.markup(),/Sauvegarder|updatePackage/);
});

test('a rejected confirmation lets the admin edit and request a fresh preview', async()=>{
  const f=fixture(async(method,path)=>{
    if(path==='/packages/enriched') return {packages:[pkg]};
    if(path.startsWith('/members?')) return {members:[member]};
    if(path==='/packages/grants/preview') return {preview_token:'signed',member,package:pkg};
    throw {error:'Catalogue modifié',_httpStatus:409};
  });
  await completeForm(f);await f.field('form').listeners.submit({preventDefault(){}});
  await f.field('confirm').listeners.click();
  assert.equal(f.field('back').disabled,false);
  assert.equal(f.field('confirm').disabled,true);
  f.field('back').listeners.click();
  assert.ok(f.field('form'));
  assert.equal(f.field('bv').value,'0');
});
