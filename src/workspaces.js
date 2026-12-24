// Self-service accounts have their own CRM data. Deployment owners retain their
// separate login, provider keys, automation and mailbox permissions.
import {get,run,all,tx,now,withWorkspaceData} from './db.js';
import {hashPassword,checkPassword,token,sha256} from './crypto.js';
import {validEmail} from '../public/rules.js';
import {fail} from './errors.js';
import {cfg} from './config.js';

const sessionLifetime = 30 * 86400000;
const maxBytes = 1500000;
const allowed = new Set([
  '/api/tasks','/api/tasks/:id','/api/leads/bulk',
  '/api/overview','/api/workspaces/export',
  '/api/leads','/api/leads/import','/api/leads/rescore','/api/leads/:id',
  '/api/leads/:id/signals','/api/leads/:id/score','/api/team','/api/accounts',
  '/api/accounts/:id','/api/deals','/api/deals/:id','/api/deals/:id/notes',
  '/api/deals/insights','/api/sequences','/api/sequences/:id','/api/settings',
  '/api/settings/:key','/api/stats','/api/status','/api/stages','/api/activity',
]);
function credentials(body) {
  const email=String(body.email||'').toLowerCase().trim();
  if(!validEmail(email) || email.length>254 || typeof body.password!=='string' ||
     body.password.length<8 || body.password.length>256)
    throw fail(400,'Use an email and a password of 8 to 256 characters.');
  return {email,password:body.password,name:String(body.name||'').trim().slice(0,100) || email.split('@')[0]};
}
function createMember(space,details,role,hash) {
  const result=run('INSERT INTO sf_members(space,email,name,role,pass_hash,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING',
    space,details.email,details.name,role,hash,now());
  if(!Number(result.changes)) throw fail(409,'This address already has a workspace login. Sign in instead.');
  return Number(result.lastInsertRowid);
}
function session(member) {
  const key='ws.'+token();
  run('DELETE FROM sf_member_sessions WHERE expires_at<=?',now());
  run('INSERT INTO sf_member_sessions(key_hash,member,expires_at) VALUES (?,?,?)',sha256(key),member,now()+sessionLifetime);
  const secure=cfg().vercel || cfg().baseUrl.startsWith('https');
  return {status:200,headers:{'set-cookie':'sf_session='+key+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+sessionLifetime/1000+(secure?'; Secure':'')},data:{ok:true}};
}
export function signup(body) {
  const details=credentials(body);
  const hash=hashPassword(details.password);
  return tx(()=>{
    const space=token();
    run('INSERT INTO sf_workspaces(id,revision,data,created_at) VALUES (?,0,?,?)',space,'{}',now());
    const id=createMember(space,details,'owner',hash);
    return session(id);
  });
}
export function login(body) {
  const {email,password}=credentials(body);
  const member=get('SELECT id,pass_hash FROM sf_members WHERE email=?',email);
  if(!member || !checkPassword(password,member.pass_hash)) throw fail(401,'Wrong email or password');
  return session(member.id);
}
export function identify(key) {
  const m=get(`SELECT m.id,m.space,m.name,m.email,m.role FROM sf_members m
    JOIN sf_member_sessions s ON s.member=m.id WHERE s.key_hash=? AND s.expires_at>?`,sha256(key),now());
  if(!m) return null;
  return {user:{...m,role:m.role==='owner'?'admin':m.role},via:'cookie'};
}
export function logout(key) {
  run('DELETE FROM sf_member_sessions WHERE key_hash=?',sha256(key));
}
export function closeWorkspace(user,body) {
  if(body.confirm!=='DELETE MY WORKSPACE') throw fail(400,'Confirm workspace deletion.');
  const owner=get("SELECT pass_hash FROM sf_members WHERE id=? AND space=? AND role='owner'",user.id,user.space);
  if(!owner || typeof body.password!=='string' || !checkPassword(body.password,owner.pass_hash))
    throw fail(403,'Only the owner can close this workspace with their password.');
  return tx(()=>{
    run('DELETE FROM sf_member_sessions WHERE member IN (SELECT id FROM sf_members WHERE space=?)',user.space);
    run('DELETE FROM sf_members WHERE space=?',user.space);
    run('DELETE FROM sf_workspaces WHERE id=?',user.space);
    return {status:200,headers:{'set-cookie':'sf_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'},data:{ok:true}};
  });
}

export async function handle(route,ctx) {
  const {user,body,req,params} = ctx;
  const space=user.space;
  if(!space) throw fail(403,'Workspace membership required');
  if(route.pattern==='/api/workspaces/close') return closeWorkspace(user,body);
  if(route.pattern==='/api/users' && req.method==='POST') {
    const details=credentials(body);
    return {id:createMember(space,details,body.role==='admin'?'admin':'rep',hashPassword(details.password))};
  }
  if(route.pattern==='/api/workspaces/password') {
    const details=credentials({email:user.email,password:body.password});
    const old=get('SELECT pass_hash FROM sf_members WHERE id=? AND space=?',user.id,space);
    if(typeof body.current!=='string' || !old || !checkPassword(body.current,old.pass_hash)) throw fail(403,'Current password is incorrect.');
    const hash=hashPassword(details.password);
    return tx(()=>{
      if(!Number(run('UPDATE sf_members SET pass_hash=? WHERE space=? AND id=? AND pass_hash=?',hash,space,user.id,old.pass_hash).changes))
        throw fail(409,'Sign in again.');
      run('DELETE FROM sf_member_sessions WHERE member=?',user.id);
      return session(user.id);
    });
  }
  const members=all(`SELECT id,email,name,CASE WHEN role='owner' THEN 'admin' ELSE role END AS role,created_at
    FROM sf_members WHERE space=? ORDER BY id`,space);
  if(route.pattern==='/api/users' || route.pattern==='/api/team') return members;
  if(!allowed.has(route.pattern)) throw fail(403,'This integration belongs to the private outbound installation.');
  if(route.pattern==='/api/settings/:key' && !['routing','icp','sender'].includes(params.key))
    throw fail(403,'Unsupported workspace setting');
  if(route.pattern==='/api/leads/rescore' || route.pattern==='/api/leads/:id/score') body.ai=false;
  if(route.pattern==='/api/leads/import' && (typeof body.csv!=='string' || Buffer.byteLength(body.csv)>350000))
    throw fail(400,'Import a CSV of up to 350 KB per batch.');
  if(route.pattern==='/api/status') return {mailboxes:[],providers:{},intelligence:{},next:[],sending:{autoSend:false}};
  const state=get('SELECT revision,data FROM sf_workspaces WHERE id=?',space);
  if(!state) throw fail(401,'Sign in again.');
  if(route.pattern==='/api/workspaces/export') return {
    format:1,exported_at:now(),members,records:JSON.parse(state.data)
  };
  if(route.pattern==='/api/overview') ctx.storage={used:Buffer.byteLength(state.data),limit:maxBytes};
  const write=req.method!=='GET';
  const {result,data}=await withWorkspaceData(JSON.parse(state.data),members,()=>route.handler(ctx),write);
  if(write) {
    const encoded=JSON.stringify(data);
    if(Buffer.byteLength(encoded)>maxBytes) throw fail(413,'Workspace size limit reached (1.5 MB). Export records before removing older data.');
    // Avoid overwriting a concurrent edit from a teammate or another tab.
    const changed=run('UPDATE sf_workspaces SET data=?,revision=revision+1 WHERE id=? AND revision=?',encoded,space,state.revision);
    if(!Number(changed.changes)) throw fail(409,'Another edit was saved first. Refresh and retry.');
  }
  return result;
}
