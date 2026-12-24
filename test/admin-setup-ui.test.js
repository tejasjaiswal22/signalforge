import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tag, text) { Object.assign(this, { tag, text, nodeType:1, children:[], attributes:{}, listeners:{} }); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key,value) { this.attributes[key] = value; if (key === 'id') this.id = value; }
  addEventListener(key,fn) { this.listeners[key] = fn; }
  get firstChild() { return this.children[0] || new Element('svg'); }
}
const find = (el, pred) => pred(el) ? el : el.children.map(x => find(x,pred)).find(Boolean);
const appJS = fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8').replace(/\nboot\(\);\s*$/, '');
async function render(hash, bootstrap) {
  const app = new Element('main'), requests = [];
  const location = {hash,pathname:'/',search:''};
  const context = vm.createContext({location,URLSearchParams,history:{replaceState(){ location.hash = ''; }},
    document:{createElement:tag=>new Element(tag),createTextNode:text=>new Element('#text',text),querySelector:()=>app},
    fetch:async(method, options)=> {
      requests.push({method,body:options.body && JSON.parse(options.body)});
      return {ok:method==='/api/bootstrap',text:async()=>JSON.stringify(method==='/api/bootstrap' ? bootstrap : {error:'Invalid setup token'})};
    }
  });
  await vm.runInContext(appJS+'\nauthScreen()',context);
  return {app,requests,location};
}
test('first admin never sees a setup-token field; only a private link opens onboarding', async () => {
  const setup = {needsSetup:true,setupTokenRequired:true};
  const anonymous = await render('',setup);
  assert.equal(find(anonymous.app,e=>e.id==='auth-name'),undefined);
  assert.equal(find(anonymous.app,e=>e.text==='Create admin account'),undefined);
  assert.ok(find(anonymous.app,e=>e.text==='Sign in'));
  assert.ok(find(anonymous.app,e=>e.attributes.href==='/?signup=1'));
  const owner = await render('#admin-setup=fixture%3F%26',setup);
  assert.equal(owner.location.hash,'');
  const fields=['auth-name','auth-email','auth-password'];
  const values=['Tejas','owner@example.test','fake-password'];
  fields.forEach((id,i)=>find(owner.app,e=>e.id===id).value=values[i]);
  assert.equal(find(owner.app,e=>e.text==='Setup token'),undefined);
  await find(owner.app,e=>e.tag==='form').listeners.submit({preventDefault(){}});
  assert.deepEqual(owner.requests[1],{method:'/api/auth/register',body:{name:values[0],email:values[1],password:values[2],setupToken:'fixture?&'}});
  assert.ok(find(owner.app,e=>e.textContent==='This setup link is no longer valid. Ask for a fresh link.'));
  const existing = await render('#admin-setup=stale',{needsSetup:false,setupTokenRequired:false});
  assert.equal(existing.location.hash,'');
  assert.equal(find(existing.app,e=>e.id==='auth-name'),undefined);
  assert.ok(find(existing.app,e=>e.text==='Sign in'));
});
