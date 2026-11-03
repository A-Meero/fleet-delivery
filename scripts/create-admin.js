'use strict';
// Usage: npm run create-admin   (prompts; password is never echoed to logs or stored in plaintext)
const readline = require('readline');
const { loadConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { hashPassword, checkPasswordPolicy } = require('../src/auth');
const { makeAudit } = require('../src/audit');
const cfg = loadConfig();

// Prompts: visible questions use readline; the password is read in raw mode so nothing is echoed.
// Piped input (automation) is also supported.
let piped = null;
function ask(q, hidden) {
  if (!process.stdin.isTTY) {
    if (!piped) { console.error('(Not an interactive terminal: reading answers from standard input - name, username, password, repeat password)'); piped = require('fs').readFileSync(0, 'utf8').split(/\r?\n/); }
    process.stdout.write(q + '\n'); return Promise.resolve(piped.shift() ?? '');
  }
  if (!hidden) return new Promise((res) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); res(a); }); });
  return new Promise((res) => {
    process.stdout.write(q);
    const stdin = process.stdin; let buf = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData); process.stdout.write('\n'); return res(buf); }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }                 // Ctrl+C
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1); else if (c >= ' ') buf += c;   // backspace / printable
      }
    };
    stdin.on('data', onData);
  });
}
(async () => {
  const name = (await ask('Administrator full name: ')).trim(), username = (await ask('Username: ')).trim();
  const pw = await ask('Password (min 10 chars): ', true), pw2 = await ask('Repeat password: ', true);
  if (!name || !username) throw new Error('Name and username are required');
  if (pw !== pw2) throw new Error('Passwords do not match');
  checkPasswordPolicy(pw);
  const db = openDb(cfg.dbFile), now = new Date().toISOString();
  const r = db.prepare("INSERT INTO users(name,username,password_hash,role,is_active,created_at,updated_at) VALUES(?,?,?,'admin',1,?,?)").run(name, username, hashPassword(pw), now, now);
  makeAudit(db)(null, 'user.create_admin_cli', 'user', r.lastInsertRowid, null, { name, username, role: 'admin' });
  console.log(`Administrator "${username}" created.`);
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
