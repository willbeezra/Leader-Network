import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync('public/static/admin-app.js','utf8');
const helpers=source.slice(source.indexOf('\nfunction renderAdminMemberPasswordControls('));
function fixture(api=async()=>({message:'Mot de passe modifié.'})){
 const fields={'#amp-new':{value:'a long new member password'},'#amp-confirm':{value:'a long new member password'},'#amp-admin':{value:'admin password'},'[data-password-feedback]':{textContent:'',hidden:true,className:''}};
 const panel={dataset:{memberId:'member/id'},querySelector:id=>fields[id]};
 const button={disabled:false,textContent:'Modifier',closest:()=>panel};
 const calls=[],toasts=[],sandbox={apiAdmin:async(...args)=>{calls.push(args);return api(...args);},showToast:value=>toasts.push(value)};
 runInNewContext(helpers,sandbox);return{...sandbox,sandbox,fields,panel,button,calls,toasts};
}
test('member edit renders both direct password controls and the existing email action',async()=>{
 const f=fixture();let html='';f.sandbox.showModal=value=>{html=value;};f.sandbox.apiAdmin=async()=>({member:{first_name:'Test',last_name:'Member',email:'fixture@example.invalid'}});
 const start=source.indexOf('async function editMember(id)'),end=source.indexOf('async function saveMemberEdit(',start);
 runInNewContext(source.slice(start,end),f.sandbox);await f.sandbox.editMember('member');
 for(const text of ['amp-new','amp-confirm','amp-admin','Modifier le mot de passe du membre','Envoyer un lien de réinitialisation','Sauvegarder'])assert.ok(html.includes(text),text);
 assert.match(f.renderAdminMemberPasswordControls('x" onclick="bad'),/data-member-id="x&quot; onclick=&quot;bad"/);
});
test('direct password action validates input and clears credentials after success',async()=>{
 const f=fixture();f.fields['#amp-confirm'].value='different';await f.changeMemberPasswordFromAdmin(f.button);assert.equal(f.calls.length,0);assert.equal(f.fields['[data-password-feedback]'].hidden,false);
 f.fields['#amp-confirm'].value=f.fields['#amp-new'].value;await f.changeMemberPasswordFromAdmin(f.button);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'PUT');assert.equal(f.calls[0][1],'/members/member%2Fid/password');assert.equal(f.calls[0][2].admin_password,'admin password');
 for(const id of ['#amp-new','#amp-confirm','#amp-admin'])assert.equal(f.fields[id].value,'');
 assert.equal(f.button.disabled,false);assert.equal(f.fields['[data-password-feedback]'].textContent,'Mot de passe modifié.');
});
test('pending submissions cannot be duplicated and failures clear only the admin credential',async()=>{
 let reject;const f=fixture(()=>new Promise((_,r)=>{reject=r;}));
 const pending=f.changeMemberPasswordFromAdmin(f.button);assert.equal(f.button.disabled,true);await f.changeMemberPasswordFromAdmin(f.button);assert.equal(f.calls.length,1);
 reject({error:'Mot de passe administrateur incorrect.'});await pending;
 assert.equal(f.fields['#amp-admin'].value,'');assert.equal(f.fields['#amp-new'].value,'a long new member password');assert.equal(f.button.disabled,false);
 assert.equal(f.fields['[data-password-feedback]'].textContent,'Mot de passe administrateur incorrect.');
});
