// Optional: loads clearly fictional demo data so you can record a walkthrough. Safe to run twice.
import { openDb, get, run, now } from '../src/db.js';
import { bootstrapData } from '../src/server.js';
import { hashPassword } from '../src/crypto.js';
import { importLeads, scoreLead } from '../src/service.js';

openDb(); bootstrapData();
let admin = get("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
if (!admin) {
  run('INSERT INTO users(email,name,pass_hash,role,created_at) VALUES(?,?,?,?,?)', 'demo@example.com', 'Demo Admin', hashPassword('demo-password-1'), 'admin', now());
  admin = get("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
  console.log('Created demo admin: demo@example.com / demo-password-1 (change it)');
}
const csv = `Company,Name,Email,Title,Email Status,Signal,Industry,Country,Size
Northwind Voice,Priya Nair,priya@northwind-voice.example,Founder,unknown,Opened a Head of Growth role,Voice AI,India,12
Lumen Collections,Marco Diaz,marco@lumen-collect.example,CEO,unknown,Launched an AI calling pilot,Collections,United States,40
Pebble Support,Aiko Tanaka,aiko@pebble-support.example,VP Sales,unknown,Raised a seed round,Conversational AI,Japan,18
Harbor Pay,Sam Okoro,sam@harborpay.example,Operations Manager,unknown,,Fintech,Nigeria,150`;
const r = await importLeads(admin, csv);
console.log(`Seeded ${r.created} fictional leads. Emails are marked unknown on purpose: verify real addresses before sending.`);
