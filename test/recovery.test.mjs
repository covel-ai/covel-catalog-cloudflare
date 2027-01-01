import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,copyFile,symlink,readFile,writeFile } from 'node:fs/promises';
import { execFile,spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { PACKAGER_VERSION, sha256 } from '@covel/catalog-kit/hash';
import { setup,entry,catalog,secrets } from './helpers.mjs';
import { verifyBackup } from '../scripts/backup.mjs';
import { restoreBackup, prepareImportSql } from '../scripts/restore.mjs';
const execute=promisify(execFile),root=process.cwd();
async function project(){
  const directory=await mkdtemp(path.join(os.tmpdir(),'covel-recovery-'));
  await symlink(path.join(root,'node_modules'),path.join(directory,'node_modules'));
  const config=JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
  config.d1_databases[0].database_id='00000000-0000-0000-0000-000000000000';
  await writeFile(path.join(directory,'wrangler.jsonc'),JSON.stringify(config));
  await copyFile(path.join(root,'catalog-kit.lock.json'),path.join(directory,'catalog-kit.lock.json'));
  return directory;
}
test('Wrangler SQL export plus private R2 backup restores exact counters, policy, search and redeemable old tickets',async t=>{
  const source=await project(),h=await setup(t,{directory:path.join(source,'.wrangler/state/v3')});await h.policy();await h.publish(catalog());
  const detail=(await h.raw(`/v1/entries/${encodeURIComponent(entry().key)}`)).data;
  const bytes=Buffer.from('PK recovery fixture'),digest=sha256(bytes),key=`artifacts/${digest}.zip`;
  await h.bucket.put(key,bytes,{sha256:digest,customMetadata:{sha256:digest}});
  const artifact={storageKey:key,artifactSha256:digest,contentHash:'c'.repeat(64),packagerVersion:PACKAGER_VERSION,hashScheme:'covel-package-v1',size:bytes.length,filename:'recovery.zip'};
  await h.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').bind(detail.revisionId,artifact.packagerVersion,digest,JSON.stringify(artifact),Date.now()).run();
  const ticket=(await h.raw('/v1/downloads','POST',{key:entry().key,revisionId:detail.revisionId,idempotencyKey:'recovery-ticket-000001'})).data;
  assert.ok(ticket.url);
  await h.db.prepare("UPDATE settings SET value='1' WHERE key='maintenance'").run();await h.close();
  const backup=path.join(source,'backup');
  await execute(process.execPath,[path.join(root,'scripts/backup.mjs'),'create',backup],{cwd:source,maxBuffer:4*1024**2,env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  const verified=await verifyBackup(backup);assert.equal(verified.files.length,2);
  const target=await project(),restored=await setup(t,{directory:path.join(target,'.wrangler/state/v3')});
  await execute(process.execPath,[path.join(root,'scripts/restore.mjs'),backup],{cwd:target,maxBuffer:4*1024**2,env:{...process.env,CATALOG_API_URL:String(await restored.mf.ready),CATALOG_OPS_TOKEN:secrets.OPS_TOKEN,WRANGLER_SEND_METRICS:'false'}});
  assert.equal((await restored.db.prepare("SELECT value FROM settings WHERE key='maintenance'").first()).value,'1');
  assert.equal((await restored.db.prepare('SELECT requests FROM counters').first()).requests,1);
  assert.equal((await restored.db.prepare('SELECT count(*) n FROM tickets').first()).n,1);
  await restored.db.prepare("UPDATE settings SET value='0' WHERE key='maintenance'").run();
  assert.equal((await restored.raw('/v1/catalog?q=Demo')).data.total,1);
  await restored.unblockGitHub();const response=await restored.mf.dispatchFetch(ticket.url);
  assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
  const object=verified.files.find(f=>f.key);await writeFile(path.join(backup,object.file),'corrupt');await assert.rejects(verifyBackup(backup),/integrity/);
});

async function writeMinimalBackup(sql) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'covel-backup-unit-'));
  const bytes = Buffer.from(sql, 'utf8');
  await writeFile(path.join(dir, 'database.sql'), bytes);
  const manifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    kit: '0'.repeat(40),
    files: [{ file: 'database.sql', size: bytes.length, sha256: sha256(bytes) }],
  };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

function wranglerIn(cwd, commands) {
  return (args, capture = false) => {
    const commandIndex = args.indexOf('--command');
    if (commandIndex !== -1) commands.push(args[commandIndex + 1]);
    const r = spawnSync(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
      cwd,
      encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'pipe',
      maxBuffer: 64 * 1024 ** 2,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });
    if (r.status !== 0) throw new Error('Recovery failed; keep maintenance enabled');
    return r.stdout;
  };
}

test('restore refuses a migrated DB containing only a policy row without mutating maintenance or triggers', async (t) => {
  const target = await project();
  const h = await setup(t, { directory: path.join(target, '.wrangler/state/v3') });
  await h.policy();
  const backup = await writeMinimalBackup("INSERT INTO settings VALUES('maintenance','1');\n");
  const commands = [];
  await assert.rejects(
    restoreBackup(backup, {
      url: String(await h.mf.ready),
      token: secrets.OPS_TOKEN,
      cli: wranglerIn(target, commands),
    }),
    /Restore requires an empty, freshly migrated target.*policies/,
  );
  assert.equal(commands.length, 1, 'must fail on the emptiness check before any write');
  assert.equal((await h.db.prepare("SELECT value FROM settings WHERE key='maintenance'").first()).value, '0');
  assert.equal((await h.db.prepare('SELECT count(*) n FROM policies').first()).n, 1);
  assert.equal((await h.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='ticket_count'").first())?.name, 'ticket_count');
});

test('restore keeps maintenance=1 and restores ticket_count if database.sql import fails midway', async (t) => {
  const target = await project();
  const h = await setup(t, { directory: path.join(target, '.wrangler/state/v3') });
  const sql = [
    'INSERT INTO "settings" ("key","value") VALUES(\'maintenance\',\'0\');',
    "INSERT INTO settings VALUES('artifact_epoch','7');",
    'INSERT INTO github_gate VALUES(1,NULL,0,0,0,0,0);',
    'INSERT INTO dispatch_gate VALUES(1,0);',
    'INSERT INTO nonexistent_table VALUES(1);',
  ].join('\n') + '\n';
  const prepared = prepareImportSql(sql);
  assert.match(prepared, /^INSERT OR IGNORE INTO "settings" \("key","value"\) VALUES\('maintenance','0'\);/m);
  assert.match(prepared, /^INSERT OR IGNORE INTO settings VALUES\('artifact_epoch','7'\);/m);
  const backup = await writeMinimalBackup(sql);
  const commands = [];
  await assert.rejects(
    restoreBackup(backup, {
      url: String(await h.mf.ready),
      token: secrets.OPS_TOKEN,
      cli: wranglerIn(target, commands),
    }),
    /Recovery failed; keep maintenance enabled/,
  );
  assert.ok(
    commands.every((cmd) => !/DELETE\s+FROM\s+settings\s*;/i.test(cmd)),
    `must never delete the maintenance row from settings: ${JSON.stringify(commands)}`,
  );
  assert.equal((await h.db.prepare("SELECT value FROM settings WHERE key='maintenance'").first()).value, '1');
  assert.equal((await h.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='ticket_count'").first())?.name, 'ticket_count');
  assert.equal((await h.db.prepare('SELECT count(*) n FROM github_gate').first()).n, 1);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM dispatch_gate').first()).n, 1);
});
