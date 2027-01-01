import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PACKAGER_VERSION, sha256 } from '@covel/catalog-kit/hash';
import { setup,entry,catalog,policy,secrets } from './helpers.mjs';
import { Store } from '../src/store.mjs';
import worker from '../src/worker.mjs';
import { publicationManifest } from '../scripts/publish.mjs';
const stamp=n=>new Date(Date.parse('2026-10-29T12:00:00Z')+n*1000).toISOString();
const key=entry().key;
test('real workerd D1: uninitialized fail-closed, atomic publication, indexed search and stable cursor',async t=>{
  const h=await setup(t);
  assert.equal((await h.raw('/healthz')).status,200);
  assert.equal((await h.raw('/v1/catalog')).status,503);
  await h.policy();
  const entries=Array.from({length:30},(_,i)=>entry({path:`plugins/p${i}`,id:`p${i}`,name:`Package ${String(i).padStart(2,'0')}`,stars:i,description:i===3?'独特世界故事':'A plugin for stories.'}));
  const receipt=await h.publish(catalog(entries));assert.equal(receipt.stats.entries,30);
  const page=await h.raw('/v1/catalog?sort=stars');assert.equal(page.status,200);assert.equal(page.data.items.length,24);assert.equal(page.data.items[0].stars,29);
  const oldCursor=page.data.nextCursor;
  assert.equal((await h.raw('/v1/catalog?q=独特')).data.total,1);
  assert.equal((await h.raw('/v1/catalog?q=故事')).data.total,1);
  assert.equal((await h.raw('/v1/catalog?q=Package%2003')).data.total,1);
  const staged=publicationManifest(catalog([entry()],{generatedAt:stamp(1)}));
  const ingest=h.client(secrets.PLUGINS_INGEST_TOKEN);
  const start=await ingest.json('/admin/snapshots/plugins',{data:staged.manifest});
  assert.equal((await h.raw('/v1/catalog')).data.total,30);
  await assert.rejects(ingest.json(`/admin/snapshots/plugins/${start.snapshotId}/finish`,{data:{}}));
  await ingest.json(`/admin/snapshots/plugins/${start.snapshotId}/records/0`,{data:staged.records[0]});
  const resumed=await ingest.json('/admin/snapshots/plugins',{data:{...staged.manifest,generatedAt:stamp(2)}});
  assert.equal(resumed.snapshotId,start.snapshotId);
  assert.equal(resumed.next,1);
  await ingest.json(`/admin/snapshots/plugins/${start.snapshotId}/finish`,{data:{}});
  const next=await h.raw(`/v1/catalog?sort=stars&cursor=${encodeURIComponent(oldCursor)}`);assert.equal(next.data.items.length,6);assert.equal(next.data.snapshotId,receipt.snapshotId);
  await h.policy(policy([],2));assert.equal((await h.raw(`/v1/catalog?sort=stars&cursor=${encodeURIComponent(oldCursor)}`)).status,409);
  await assert.rejects(ingest.json('/admin/snapshots/worlds',{data:staged.manifest}));
  const plan=await h.db.prepare('EXPLAIN QUERY PLAN SELECT key FROM snapshot_entries WHERE kind=? ORDER BY stars DESC,key LIMIT 24').bind('plugins').all();
  assert.match(JSON.stringify(plan.results),/entries_stars/);
});

test('real workerd R2: durable single flight, fenced upload, atomic tickets, Range/HEAD and current policy',async t=>{
  const h=await setup(t);await h.policy();await h.publish(catalog());
  const detail=(await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  const input={key,revisionId:detail.revisionId,idempotencyKey:'same-request-key-12345'};
  const pending=await Promise.all(Array.from({length:6},()=>h.raw('/v1/downloads','POST',input)));
  assert.ok(pending.every(r=>r.status===202),JSON.stringify(pending));assert.equal(new Set(pending.map(r=>r.data.jobId)).size,1);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM tickets').first()).n,0);
  const runner=h.client(secrets.RUNNER_TOKEN);
  const claims=await Promise.all([runner.json('/internal/claim',{data:{}}),h.client(secrets.RUNNER_TOKEN,true).json('/internal/claim',{data:{}})]);
  assert.equal(claims.filter(Boolean).length,1);const lease=claims.find(Boolean),base=`/internal/jobs/${lease.job.id}`,job=h.client(lease.leaseToken);
  await assert.rejects(runner.json(`${base}/complete-artifact`,{data:{}}));
  const bytes=Buffer.from('PK synthetic archive bytes for storage gate tests'),hash=sha256(bytes);
  await assert.rejects(job.json(`${base}/artifact/${'e'.repeat(64)}`,{method:'PUT',bytes}));
  await job.json(`${base}/artifact/${hash}`,{method:'PUT',bytes});
  const artifact={artifactSha256:hash,contentHash:'c'.repeat(64),hashScheme:'covel-package-v1',packagerVersion:PACKAGER_VERSION,size:bytes.length,filename:'demo.zip'};
  await job.json(`${base}/complete-artifact`,{data:artifact});
  await h.unblockGitHub();const ready=await h.raw('/v1/downloads','POST',input);assert.equal(ready.status,200,JSON.stringify(ready));
  const retried=await h.raw('/v1/downloads','POST',input);assert.equal(retried.status,200);assert.equal(retried.data.url,ready.data.url);
  assert.equal((await h.db.prepare('SELECT requests FROM counters WHERE entry_key=?').bind(key).first()).requests,1);
  const peer=await h.mf.getWorker('peer');
  const range = await peer.fetch(ready.data.url, { headers: { range: 'bytes=0-3' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes 0-3/${bytes.length}`);
  assert.equal(range.headers.get('content-length'), '4');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 4));
  const head = await h.mf.dispatchFetch(ready.data.url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal(head.headers.get('content-range'), null);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  await h.policy(policy([{id:'deny',repositoryId:42,commitSha:entry().commitSha,reason:'withdrawn',createdAt:new Date().toISOString()}],2));
  assert.equal((await h.mf.dispatchFetch(ready.data.url)).status,410);
  assert.equal((await h.raw('/v1/catalog')).data.total,0);
  assert.equal((await h.raw('/v1/downloads','POST',input)).status,410);
  await h.policy(policy([],3));await h.unblockGitHub();assert.equal((await h.mf.dispatchFetch(ready.data.url)).status,200);
  h.setRepository({id:42,private:true,owner:{id:7}});await h.unblockGitHub();assert.equal((await h.mf.dispatchFetch(ready.data.url)).status,410);
  assert.equal((await h.db.prepare('SELECT requests FROM counters WHERE entry_key=?').bind(key).first()).requests,1);
});

test('a poll racing artifact completion issues one ticket without a spurious recovery error',async t=>{
  const h=await setup(t);await h.policy();await h.publish(catalog());
  const {revisionId}=(await h.raw('/v1/catalog')).data.items[0];
  const input={key,revisionId,idempotencyKey:'concurrent-completion-001'};
  assert.equal((await h.raw('/v1/downloads','POST',input)).status,202);
  const lease=await h.client(secrets.RUNNER_TOKEN).json('/internal/claim',{data:{}});
  const base=`/internal/jobs/${lease.job.id}`,job=h.client(lease.leaseToken);
  const bytes=Buffer.from('PK fixture'),hash=sha256(bytes);
  await job.json(`${base}/artifact/${hash}`,{method:'PUT',bytes});
  const artifact={artifactSha256:hash,contentHash:'c'.repeat(64),hashScheme:'covel-package-v1',packagerVersion:PACKAGER_VERSION,size:bytes.length,filename:'demo.zip'};
  // Complete the real transaction just after the first cache miss.
  let completed=false;
  const DB={
    batch:queries=>h.db.batch(queries),
    prepare(sql){
      const query=h.db.prepare(sql);
      if(completed||!sql.includes('FROM prepared_artifacts'))return query;
      return {bind:(...args)=>({first:async()=>{
        const row=await query.bind(...args).first();
        assert.equal(row,null);
        await job.json(`${base}/complete-artifact`,{data:artifact});
        completed=true;
        return row;
      }})};
    }
  };
  const GITHUB={fetch:async()=>Response.json({id:42,private:false,owner:{id:7}})};
  const request=new Request('https://api.covel.cc/v1/downloads',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  const response=await worker.fetch(request,{DB,BUCKET:h.bucket,GITHUB,...secrets,PUBLIC_URL:'https://api.covel.cc'},{waitUntil(){}});
  assert.equal(completed,true);
  assert.equal(response.status,200);
  const ticket=await response.json();
  await h.unblockGitHub();
  assert.equal((await h.raw('/v1/downloads','POST',input)).data.url,ticket.url);
  assert.equal((await h.db.prepare('SELECT requests FROM counters WHERE entry_key=?').bind(key).first()).requests,1);
});

test('unarchiving the same revision restores its download and preserves the original commit',async t=>{
  const h=await setup(t);await h.policy();
  await h.publish(catalog([entry({status:'archived'})]));
  const detail=async()=> (await h.raw('/v1/entries/'+encodeURIComponent(key))).data;
  const original=await detail();
  const input={key,revisionId:original.revisionId,idempotencyKey:'unarchive-request-001'};
  const download=()=>h.raw('/v1/downloads','POST',input);
  assert.equal((await download()).status,409);
  await h.publish(catalog([entry({commitSha:'e'.repeat(40)})],{generatedAt:stamp(1)}));
  assert.equal((await detail()).revisionId,original.revisionId);
  assert.equal((await download()).status,202);
  const claim=await h.client(secrets.RUNNER_TOKEN).json('/internal/claim',{data:{}});
  assert.equal(claim.job.payload.entry.status,'indexed');
  assert.equal(claim.job.payload.entry.commitSha,original.commitSha);
  const history=await h.raw('/v1/entries/'+encodeURIComponent(key)+'/versions');
  assert.equal(history.data[0].metadata.status,'indexed');
  await h.publish(catalog([entry({status:'archived',fetchedAt:stamp(2)})],{generatedAt:stamp(2)}));
  assert.equal((await download()).status,409);
});

test('lease expiry, retries, shared budget and independent kind publication are durable',async t=>{
  const h=await setup(t);await h.policy();await h.publish(catalog());
  const runner=h.client(secrets.RUNNER_TOKEN);
  await runner.json('/internal/enqueue-collection',{data:{kind:'worlds',round:'test'}});
  const one=await runner.json('/internal/claim',{data:{}});const old=h.client(one.leaseToken),base=`/internal/jobs/${one.job.id}`;
  await h.db.prepare('UPDATE jobs SET lease_until=0 WHERE id=?').bind(one.job.id).run();
  const two=await runner.json('/internal/claim',{data:{}});assert.notEqual(one.leaseToken,two.leaseToken);
  await assert.rejects(old.json(`${base}/heartbeat`,{data:{}}));
  const fresh=h.client(two.leaseToken);
  const reservations=await Promise.allSettled(Array.from({length:5},()=>fresh.json(`${base}/github/reserve`,{data:{}})));
  assert.equal(reservations.filter(r=>r.status==='fulfilled').length,1);
  await fresh.json(`${base}/fail`,{data:{retryable:true,code:'github_budget'}});
  assert.equal(await runner.json('/internal/claim',{data:{}}),null);
  const paused=await h.db.prepare('SELECT attempts,available FROM jobs WHERE id=?').bind(one.job.id).first();
  assert.equal(paused.attempts,1,'quota pauses refund the latest attempt');
  assert.ok(paused.available>Math.floor(Date.now()/3600000)*3600000+3599999,'resume after the shared hourly reset');
  const worlds=catalog([entry({kind:'worlds'})],{kind:'worlds',topics:['covel-world'],generatedAt:stamp(2)});await h.publish(worlds);
  assert.equal((await h.raw('/v1/catalog?kind=plugins')).data.total,1);assert.equal((await h.raw('/v1/catalog?kind=worlds')).data.total,1);
  const dir=h.directory;await h.close();const restored=await setup(t,{directory:dir,initialize:false});
  assert.equal((await restored.raw('/v1/catalog')).data.total,1);
  assert.equal((await restored.db.prepare('SELECT used FROM github_gate').first()).used,1);
  assert.equal((await restored.db.prepare('SELECT state FROM jobs WHERE id=?').bind(one.job.id).first()).state,'queued');
});

test('anonymous reads have a persistent sublimit without starving authenticated Actions',async t=>{
  const h=await setup(t),runner=h.client(secrets.RUNNER_TOKEN);
  await runner.json('/internal/enqueue-collection',{data:{kind:'plugins',round:'quota'}});
  const claim=await runner.json('/internal/claim',{data:{}}),client=h.client(claim.leaseToken),base=`/internal/jobs/${claim.job.id}`;
  await h.db.prepare('UPDATE github_gate SET window=?,used=50,anonymous_used=50,cooldown=0,lease_until=0').bind(Math.floor(Date.now()/3600000)).run();
  await assert.rejects(client.json(`${base}/github/reserve`,{data:{authenticated:false}}),e=>e.status===429);
  const reserved=await client.json(`${base}/github/reserve`,{data:{authenticated:true}});
  assert.equal(reserved.used,51);
  assert.equal((await h.db.prepare('SELECT anonymous_used FROM github_gate').first()).anonymous_used,50);
  await h.unblockGitHub();
  await h.db.prepare('UPDATE github_gate SET window=window-1').run();
  assert.equal((await client.json(`${base}/github/reserve`,{data:{authenticated:false}})).used,1);
  assert.equal((await h.db.prepare('SELECT anonymous_used FROM github_gate').first()).anonymous_used,1);
});

test('incremental rows, append-only release conflicts, tag movement and removal preserve historical snapshots',async t=>{
  const h=await setup(t);await h.policy();
  const first=await h.publish(catalog());
  const old=(await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  await h.publish(catalog([entry({fetchedAt:stamp(1)})],{generatedAt:stamp(1)}));
  assert.equal((await h.db.prepare('SELECT count(*) n FROM snapshot_entries').first()).n,1,'unchanged metadata reuses its indexed row');
  assert.equal((await h.db.prepare('SELECT count(*) n FROM revisions').first()).n,1);
  assert.equal((await h.raw('/v1/catalog')).data.total,1);
  const tag=entry({sourceRef:{type:'tag',name:'demo/v1.0.0'}});
  await h.publish(catalog([entry()],{generatedAt:stamp(2)}),[tag]);
  const history=(await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  const release=history.find(r=>r.channel==='release');assert.equal(release.conflict,false);
  await h.publish(catalog([entry()],{generatedAt:stamp(3)}),[{...tag,commitSha:'f'.repeat(40),sourceTreeHash:'e'.repeat(64)}]);
  const later=(await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  assert.equal(later.find(r=>r.revisionId===release.revisionId).commitSha,tag.commitSha);
  assert.ok(later.some(r=>r.conflict));
  assert.equal((await h.raw('/v1/downloads','POST',{key,revisionId:later.find(r=>r.conflict).revisionId,idempotencyKey:'conflicting-request-0001'})).status,409);
  const moved=entry({path:'plugins/renamed'});await h.publish(catalog([moved],{generatedAt:stamp(4)}));
  assert.equal((await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).status,404);
  assert.equal((await h.raw('/v1/catalog')).data.items[0].key,moved.key);
  assert.ok((await h.db.prepare('SELECT count(*) n FROM revisions').first()).n>=4);
  const receipt=await h.publish(catalog([entry()],{generatedAt:stamp(5)}));
  const restored=(await h.raw('/v1/catalog')).data;
  assert.equal(restored.total,1,'a removed package can return with its original identity');
  assert.equal(restored.items[0].key,key);
  assert.equal(restored.snapshotId,receipt.snapshotId);
  assert.notEqual(restored.snapshotId,first.snapshotId);
  const retry=await h.publish(catalog([entry()],{generatedAt:stamp(6)}));
  assert.equal(retry.snapshotId,restored.snapshotId);
  assert.equal(retry.published,true);
  await assert.rejects(h.publish(catalog([moved],{generatedAt:stamp(4)})),e=>e.status===409);
});

test('scheduled renewal keeps the live rules and both snapshots, even on repeat delivery',async t=>{
  const h = await setup(t);
  const {triggers} = JSON.parse(await readFile('wrangler.jsonc','utf8'));
  const service = await h.mf.getWorker('primary');
  const tick = async () => {
    for (const cron of triggers.crons) assert.equal((await service.scheduled({cron})).outcome,'ok');
  };
  const rules = [{id:'deny',kind:'plugins',repositoryId:42,reason:'withdrawn',createdAt:stamp(0)}];
  await h.policy(policy(rules,12));
  const plugins = await h.publish(catalog());
  const worlds = await h.publish(catalog([entry({kind:'worlds'})],{kind:'worlds',topics:['covel-world']}));

  await h.db.prepare("UPDATE settings SET value='1' WHERE key='maintenance'").run();
  await tick();
  await h.db.prepare("UPDATE settings SET value='0' WHERE key='maintenance'").run();
  assert.equal((await h.raw('/v1/policy')).data.sequence,12);
  await tick();
  const renewed = (await h.raw('/v1/policy')).data;
  assert.equal(renewed.sequence,13);
  assert.deepEqual(renewed.rules,rules);
  assert.equal(Date.parse(renewed.expiresAt) - Date.parse(renewed.issuedAt), 30 * 86_400_000);
  await tick();
  assert.deepEqual((await h.raw('/v1/policy')).data,renewed);
  for (const [kind,snapshot,total] of [['plugins',plugins,0],['worlds',worlds,1]]) {
    const {status,data} = await h.raw('/v1/catalog?kind='+kind);
    assert.equal(status,200);
    assert.equal(data.snapshotId,snapshot.snapshotId);
    assert.equal(data.total,total);
  }
});

test('renewal checks the seven-day boundary and respects concurrent maintenance and review',async t=>{
  const h = await setup(t), day = 86_400_000, now = Date.now();
  const storeAt = (time, db=h.db) => new Store(db,secrets.CURSOR_SECRET,()=>time);
  await assert.rejects(storeAt(now).renewPolicy(),{code:'policy_unavailable'});
  const initial = {...policy([],5),expiresAt:new Date(now+10*day).toISOString()};
  await h.policy(initial);
  await assert.rejects(storeAt(now+10*day).renewPolicy(),{code:'policy_unavailable'});
  await storeAt(now+3*day-1).renewPolicy();
  assert.deepEqual((await h.raw('/v1/policy')).data,initial);

  const beforeWrite = action => ({
    prepare: sql => h.db.prepare(sql),
    async batch(statements) {
      await action();
      return h.db.batch(statements);
    }
  });
  const maintenance = beforeWrite(()=>h.db.prepare("UPDATE settings SET value='1' WHERE key='maintenance'").run());
  await assert.rejects(storeAt(now+3*day,maintenance).renewPolicy(),{code:'state_changed'});
  await h.db.prepare("UPDATE settings SET value='0' WHERE key='maintenance'").run();
  const renewed = await storeAt(now+3*day).renewPolicy();
  assert.equal(renewed.sequence,6);

  const manual = policy([{id:'withdraw',ownerId:7,reason:'reviewed',createdAt:stamp(0)}],7);
  const review = beforeWrite(()=>h.policy(manual));
  await assert.rejects(storeAt(Date.parse(renewed.expiresAt)-day,review).renewPolicy(),{code:'state_changed'});
  assert.deepEqual((await h.raw('/v1/policy')).data,manual);
});

test('all policy dimensions gate cached artifacts and old versions, and missing/expired policy fails closed',async t=>{
  const h=await setup(t);await h.policy();await h.publish(catalog());
  const original=(await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  const bytes=Buffer.from('PK policy fixture'),digest=sha256(bytes),storageKey=`artifacts/${digest}.zip`;
  const artifact={artifactSha256:digest,contentHash:'c'.repeat(64),packagerVersion:PACKAGER_VERSION,hashScheme:'covel-package-v1',size:bytes.length,filename:'policy.zip',storageKey};
  await h.bucket.put(storageKey,bytes,{sha256:digest,customMetadata:{sha256:digest}});
  await h.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').bind(original.revisionId,artifact.packagerVersion,digest,JSON.stringify(artifact),Date.now()).run();
  const input={key,revisionId:original.revisionId,idempotencyKey:'policy-request-000001'};
  const ready=await h.raw('/v1/downloads','POST',input);assert.equal(ready.status,200);
  const tickets=await Promise.all(Array.from({length:12},()=>new Store(h.db,secrets.CURSOR_SECRET).issueTicket(key,original.revisionId,artifact,'parallel-ticket-request-0001')));
  assert.equal(new Set(tickets.map(r=>r.ticket.token)).size,1);
  assert.equal((await h.db.prepare('SELECT requests FROM counters').first()).requests,2);
  let sequence=1;
  for(const target of [{repositoryId:42},{ownerId:7},{repositoryId:42,path:entry().path},{repositoryId:42,commitSha:entry().commitSha},{contentHash:artifact.contentHash},{artifactSha256:digest}]){
    await h.policy(policy([{id:'withdrawn',...target,reason:'test',createdAt:new Date().toISOString()}],++sequence));
    assert.equal((await h.raw('/v1/catalog')).data.total,0);
    assert.equal((await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data.blocked,true);
    assert.equal((await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data[0].blocked,true);
    assert.equal((await h.mf.dispatchFetch(ready.data.url)).status,410);
  }
  await h.policy(policy([],++sequence));
  const changed=entry({commitSha:'d'.repeat(40),sourceTreeHash:'e'.repeat(64)});await h.publish(catalog([changed],{generatedAt:stamp(1)}));
  await h.policy(policy([{id:'old-only',repositoryId:42,commitSha:entry().commitSha,reason:'old version withdrawn',createdAt:new Date().toISOString()}],++sequence));
  assert.equal((await h.raw('/v1/catalog')).data.total,1);
  assert.equal((await h.mf.dispatchFetch(ready.data.url)).status,410);
  await h.db.prepare('UPDATE policies SET expires=0 WHERE sequence=?').bind(sequence).run();
  assert.equal((await h.raw('/v1/catalog')).status,503);assert.equal((await h.raw('/v1/downloads','POST',input)).status,503);
});

test('pending revision revalidates status and license when current snapshot indexes the same revision', async (t) => {
  const h = await setup(t);
  await h.policy();
  const store = new Store(h.db, secrets.CURSOR_SECRET);
  await h.publish(catalog([entry({
    status: 'pending', license: null, problems: ['missing-license'],
    installUrl: null, pinnedUrl: null, github: undefined, ref: undefined,
  })]));
  const old = (await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  const { revisionId } = old;
  await assert.rejects(store.revision(key, revisionId), { code: 'not_distributable' });
  const pendingHistory = (await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  assert.equal(pendingHistory[0].metadata.status, 'pending');
  assert.equal(pendingHistory[0].metadata.license, null);

  // Root repository gains MIT LICENSE in a new commit; subpackage sourceTreeHash is unchanged.
  await h.publish(catalog([entry({
    commitSha: 'd'.repeat(40), status: 'indexed', license: 'MIT', problems: [],
  })], { generatedAt: stamp(1) }));
  const current = (await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  assert.equal(current.revisionId, revisionId);
  const revalidated = await store.revision(key, revisionId);
  assert.equal(revalidated.entry.status, 'indexed');
  assert.equal(revalidated.entry.license, 'MIT');
  assert.equal(revalidated.entry.commitSha, old.commitSha);
  const indexedHistory = (await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  assert.equal(indexedHistory[0].metadata.status, 'indexed');
  assert.equal(indexedHistory[0].metadata.license, 'MIT');

  // Immutable revision record in D1 retains original source evidence.
  const stored = JSON.parse((await h.db.prepare('SELECT data FROM revisions WHERE id=?').bind(revisionId).first()).data);
  assert.equal(stored.entry.status, 'pending');
  assert.equal(stored.entry.license, null);
  assert.equal(stored.entry.commitSha, old.commitSha);

  // Reverting to pending or advancing to a new package tree stops projecting the old pending revision.
  await h.publish(catalog([entry({
    status: 'pending', license: null, problems: ['missing-license'],
    installUrl: null, pinnedUrl: null, github: undefined, ref: undefined,
  })], { generatedAt: stamp(2) }));
  await assert.rejects(store.revision(key, revisionId), { code: 'not_distributable' });
  assert.equal((await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data[0].metadata.license, null);

  await h.publish(catalog([entry({ sourceTreeHash: 'e'.repeat(64) })], { generatedAt: stamp(3) }));
  await assert.rejects(store.revision(key, revisionId), { code: 'not_distributable' });
  const oldInHistory = (await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data.find((v) => v.revisionId === revisionId);
  assert.equal(oldInHistory.metadata.status, 'pending');
  assert.equal(oldInHistory.metadata.license, null);
});

test('bounded versions history always includes active current revision after 201+ revisions and branch revert', async (t) => {
  const h = await setup(t);
  await h.policy();
  const hex = (n) => n.toString(16).padStart(64, '0');
  const commit = (n) => n.toString(16).padStart(40, '0');
  await h.publish(catalog([entry({ sourceTreeHash: hex(1), commitSha: commit(1) })]));
  const rev1 = (await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  const baseCreated = (await h.db.prepare('SELECT created FROM revisions WHERE id=?').bind(rev1.revisionId).first()).created;

  // Insert 200 newer revisions (2..201) so rev1 falls outside the top-200 created DESC window.
  const inserts = [];
  for (let i = 2; i <= 201; i++) {
    const revEntry = entry({ sourceTreeHash: hex(i), commitSha: commit(i), fetchedAt: stamp(i) });
    const revId = `rev-${String(i).padStart(4, '0')}`;
    const record = {
      revisionId: revId,
      entryKey: key,
      channel: 'branch',
      version: revEntry.version,
      commitSha: revEntry.commitSha,
      sourceTreeHash: revEntry.sourceTreeHash,
      contentHash: null,
      hashScheme: 'covel-package-v1',
      conflict: false,
      createdAt: stamp(i),
      entry: revEntry,
    };
    inserts.push(
      h.db
        .prepare('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?)')
        .bind(revId, key, revEntry.version, 'branch', revEntry.sourceTreeHash, 0, baseCreated + i * 1000, JSON.stringify(record)),
    );
  }
  await h.db.batch(inserts);

  // Branch reverts back to rev1's source tree on commit 202.
  await h.publish(catalog([entry({ sourceTreeHash: hex(1), commitSha: commit(202), fetchedAt: stamp(202) })], { generatedAt: stamp(202) }));
  const reverted = (await h.raw(`/v1/entries/${encodeURIComponent(key)}`)).data;
  assert.equal(reverted.revisionId, rev1.revisionId);

  const history = (await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  assert.equal(history.length, 200);
  const active = history.find((v) => v.revisionId === rev1.revisionId);
  assert.ok(active, 'Active reverted revision must remain present in bounded versions history');
  assert.equal(active.metadata.status, 'indexed');
  assert.equal(active.conflict, false);
  assert.equal(active.blocked, false);
  assert.equal(active.observations.length, 2);

  // Policy blocks and artifact hashes still project accurately on the reverted active revision.
  const digest = 'f'.repeat(64);
  const artifact = {
    storageKey: `artifacts/${digest}.zip`,
    artifactSha256: digest,
    contentHash: 'c'.repeat(64),
    packagerVersion: PACKAGER_VERSION,
    hashScheme: 'covel-package-v1',
    size: 42,
    filename: 'demo.zip',
  };
  await h.db
    .prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)')
    .bind(rev1.revisionId, artifact.packagerVersion, digest, JSON.stringify(artifact), Date.now())
    .run();
  await h.policy(policy([{ id: 'block-rev1', artifactSha256: digest, reason: 'blocked', createdAt: stamp(203) }], 2));
  const blockedHistory = (await h.raw(`/v1/entries/${encodeURIComponent(key)}/versions`)).data;
  assert.equal(blockedHistory.length, 200);
  const blockedActive = blockedHistory.find((v) => v.revisionId === rev1.revisionId);
  assert.equal(blockedActive.blocked, true);
  assert.equal(blockedActive.contentHash, artifact.contentHash);
  assert.equal(blockedActive.artifacts.length, 1);
});
