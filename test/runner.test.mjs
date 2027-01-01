import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { fingerprintTree,sha256 } from '@covel/catalog-kit/hash';
import { executeJob } from '../scripts/runner.mjs';
import { setup,entry,catalog,secrets } from './helpers.mjs';

async function artifactFixture(t,intercept) {
  const h=await setup(t);await h.policy();
  const worldJson=JSON.stringify({version:'1.0.0',title:{en:'Demo'},summary:{en:'A story'},main:'official.narrator',plugins:['official.narrator','official.bookkeeper'],settings:{'official.narrator':{world:{file:{en:'world.en.md'}}}}});
  const files={'worlds/demo/world.json':Buffer.from(worldJson),'worlds/demo/world.en.md':Buffer.from('# Demo\n'),'other-package/DO-NOT-INCLUDE.txt':Buffer.from('not this package')};
  const tree=Object.entries(files).map(([path,data])=>({path,type:'blob',mode:'100644',size:data.length,sha:createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')}));
  const blobs=new Map(tree.map(item=>[item.sha,files[item.path]]));
  const selected=entry({kind:'worlds',path:'worlds/demo',sourceTreeHash:fingerprintTree(tree,'worlds/demo')});
  await h.publish(catalog([selected],{kind:'worlds',topics:['covel-world']}));
  const detail=(await h.raw(`/v1/entries/${encodeURIComponent(selected.key)}`)).data;
  const request={key:selected.key,revisionId:detail.revisionId,idempotencyKey:'real-package-request-0001'};
  assert.equal((await h.raw('/v1/downloads','POST',request)).status,202);
  const claim=await h.client(secrets.RUNNER_TOKEN).json('/internal/claim',{data:{}});
  const cacheDir=await mkdtemp(path.join(os.tmpdir(),'covel-runner-'));
  const fetchImpl=async(url,init)=>{
    url=new URL(url);
    if(url.hostname==='api.covel.cc'){
      // The production gate enforces a one-second interval; this deterministic
      // transport fixture advances the gate without slowing down offline tests.
      if(url.pathname.endsWith('/github/reserve'))await h.unblockGitHub();
      if(intercept){
        const response=await intercept(url,init,h);
        if(response)return response;
      }
      return h.fetchImpl(url,init);
    }
    assert.equal(url.origin,'https://api.github.com');
    let value;
    if(url.pathname==='/repositories/42')value={id:42,full_name:'author/plugins',private:false,owner:{id:7}};
    else if(url.pathname.includes('/commits/'))value={sha:selected.commitSha,commit:{tree:{sha:'d'.repeat(40)}}};
    else if(url.pathname.includes('/git/trees/'))value={truncated:false,tree};
    else if(url.pathname.includes('/git/blobs/')){const data=blobs.get(url.pathname.split('/').at(-1));value={encoding:'base64',content:data.toString('base64'),size:data.length};}
    else assert.fail(`Unexpected GitHub route ${url.pathname}`);
    return Response.json(value);
  };
  return {h,request,files,execute:()=>executeJob({url:'https://api.covel.cc',claim,githubToken:'test-only-not-a-secret',fetchImpl,cacheDir})};
}

test('Actions runner builds only selected world bytes with the canonical packager and streams verified R2 ZIP',async t=>{
  const {h,request,files,execute}=await artifactFixture(t);
  await execute();
  await h.unblockGitHub();const ready=await h.raw('/v1/downloads','POST',request);assert.equal(ready.status,200,JSON.stringify(ready));
  await h.unblockGitHub();const response=await h.mf.dispatchFetch(ready.data.url),zip=Buffer.from(await response.arrayBuffer());
  assert.equal(sha256(zip),ready.data.artifact.artifactSha256);
  const unpacked=unzipSync(zip);assert.deepEqual(Object.keys(unpacked).sort(),['world.en.md','world.json']);
  assert.deepEqual(Buffer.from(unpacked['world.en.md']),files['worlds/demo/world.en.md']);
  assert.equal((await h.db.prepare('SELECT requests FROM counters').first()).requests,1);
});

test('a transient Worker failure retries the same ZIP and completion under one lease',async t=>{
  let uploads=0,completions=0;
  const {h,execute}=await artifactFixture(t,async(url,init,host)=>{
    if(url.pathname.includes('/artifact/')&&++uploads===1){
      // The ZIP arrived, but the runner got an error instead of the receipt.
      const uploaded=await host.fetchImpl(url,init);
      assert.equal(uploaded.status,200);
      await uploaded.arrayBuffer();
      return Response.json({code:'request_failed'},{status:500});
    }
    if(url.pathname.endsWith('/complete-artifact')&&++completions===1)
      return Response.json({code:'request_failed'},{status:500});
  });
  assert.equal((await execute()).state,'done');
  assert.equal(uploads,2);
  assert.equal(completions,2);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM object_reservations').first()).n,1);
  assert.equal((await h.db.prepare('SELECT attempts FROM jobs').first()).attempts,1);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM artifacts').first()).n,1);
});

for(const [status,code,expectedCalls,expectedState] of [
  [500,'request_failed',2,'queued'],
  [409,'content_conflict',1,'failed'],
]) test(`an upload that keeps returning ${status} fails visibly after ${expectedCalls} call(s)`,async t=>{
  let calls=0;
  const {h,execute}=await artifactFixture(t,url=>{
    if(!url.pathname.includes('/artifact/'))return;
    calls++;
    return Response.json({code},{status});
  });
  await assert.rejects(execute,/Trusted task failed/);
  assert.equal(calls,expectedCalls);
  assert.equal((await h.db.prepare('SELECT state FROM jobs').first()).state,expectedState);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM artifacts').first()).n,0);
});

test('collection runner resumes durable checkpoints and a lost shard acknowledgement without exposing a partial snapshot',async t=>{
  const h=await setup(t);await h.policy();const runner=h.client(secrets.RUNNER_TOKEN);
  await runner.json('/internal/enqueue-collection',{data:{kind:'worlds',round:'resume-test'}});
  let lease=await runner.json('/internal/claim',{data:{}}),lostAcknowledgement=false;
  const repo={id:42,full_name:'covel-ai/covel-worlds',name:'covel-worlds',private:false,disabled:false,archived:false,default_branch:'main',owner:{id:7,login:'covel-ai'},topics:['covel-world'],stargazers_count:1,license:{spdx_id:'MIT'}};
  const cacheDir=await mkdtemp(path.join(os.tmpdir(),'covel-collection-'));
  const fetchImpl=async(url,init)=>{
    url=new URL(url);
    if(url.hostname==='api.covel.cc'){
      if(url.pathname.endsWith('/github/reserve'))await h.unblockGitHub();
      const response=await h.fetchImpl(url,init);
      if(url.pathname.endsWith('/records/0')&&!lostAcknowledgement){lostAcknowledgement=true;await response.arrayBuffer();return Response.json({code:'simulated_ack_loss'},{status:503});}
      return response;
    }
    assert.equal(url.origin,'https://api.github.com');
    if(url.pathname==='/search/repositories')return Response.json({incomplete_results:false,total_count:1,items:[repo]});
    if(url.pathname==='/repositories/42'||url.pathname==='/repos/covel-ai/covel-worlds')return Response.json(repo);
    if(url.pathname.includes('/commits/'))return Response.json({sha:'a'.repeat(40),commit:{tree:{sha:'b'.repeat(40)}}});
    if(url.pathname.includes('/git/trees/'))return Response.json({truncated:false,tree:[]});
    assert.fail(`Unexpected GitHub route ${url.pathname}`);
  };
  await assert.rejects(executeJob({url:'https://api.covel.cc',claim:lease,fetchImpl,cacheDir}));
  assert.equal((await h.raw('/v1/catalog?kind=worlds')).status,503);
  assert.equal((await h.db.prepare('SELECT next_seq FROM snapshots').first()).next_seq,1);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM checkpoints').first()).n,2);
  await h.db.prepare("UPDATE jobs SET available=0 WHERE state='queued'").run();
  lease=await runner.json('/internal/claim',{data:{}});
  await executeJob({url:'https://api.covel.cc',claim:lease,fetchImpl,cacheDir});
  const published=await h.raw('/v1/catalog?kind=worlds');assert.equal(published.status,200);assert.equal(published.data.total,1);assert.equal(published.data.items[0].path,null);
  assert.equal((await h.db.prepare('SELECT count(*) n FROM snapshots').first()).n,1);
  assert.equal((await h.db.prepare('SELECT state FROM jobs').first()).state,'done');
});

for (const [label, method, makeError] of [
  ['load offline TypeError', 'GET', () => new TypeError('fetch failed')],
  ['save TimeoutError', 'PUT', () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
]) {
  test(`checkpoint ${label} keeps collection job retryable and resumable`, async (t) => {
    const h = await setup(t);
    await h.policy();
    const runner = h.client(secrets.RUNNER_TOKEN);
    await runner.json('/internal/enqueue-collection', {
      data: { kind: 'worlds', round: `transport-${label.replace(/\W+/g, '-').toLowerCase()}` },
    });
    const lease = await runner.json('/internal/claim', { data: {} });
    const repo = {
      id: 42, full_name: 'covel-ai/covel-worlds', name: 'covel-worlds',
      private: false, disabled: false, archived: false, default_branch: 'main',
      owner: { id: 7, login: 'covel-ai' }, topics: ['covel-world'], stargazers_count: 1, license: { spdx_id: 'MIT' },
    };
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'covel-transport-'));
    let checkpointCalls = 0;
    const fetchImpl = async (url, init) => {
      url = new URL(url);
      if (url.hostname === 'api.covel.cc') {
        if (url.pathname.endsWith('/github/reserve')) await h.unblockGitHub();
        if (url.pathname.includes('/checkpoint/') && (init?.method ?? 'GET') === method) {
          checkpointCalls++;
          throw makeError();
        }
        return h.fetchImpl(url, init);
      }
      assert.equal(url.origin, 'https://api.github.com');
      if (url.pathname === '/search/repositories') return Response.json({ incomplete_results: false, total_count: 1, items: [repo] });
      if (url.pathname === '/repositories/42' || url.pathname === '/repos/covel-ai/covel-worlds') return Response.json(repo);
      if (url.pathname.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40), commit: { tree: { sha: 'b'.repeat(40) } } });
      if (url.pathname.includes('/git/trees/')) return Response.json({ truncated: false, tree: [] });
      assert.fail(`Unexpected GitHub route ${url.pathname}`);
    };
    await assert.rejects(
      executeJob({ url: 'https://api.covel.cc', claim: lease, fetchImpl, cacheDir }),
      /Trusted task failed/,
    );
    assert.equal(checkpointCalls, 1);
    const job = await h.db.prepare('SELECT state, attempts, error FROM jobs WHERE id=?').bind(lease.job.id).first();
    assert.equal(job.state, 'queued');
    assert.equal(job.attempts, 1);
    assert.equal(job.error, 'collection_failed');
  });
}

test('permanent validation errors and unknown task types remain terminal (retryable: false)', async (t) => {
  const h = await setup(t);
  await h.policy();
  const runner = h.client(secrets.RUNNER_TOKEN);
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'covel-permanent-'));
  const repo = {
    id: 42, full_name: 'covel-ai/covel-worlds', name: 'covel-worlds',
    private: false, disabled: false, archived: false, default_branch: 'main',
    owner: { id: 7, login: 'covel-ai' }, topics: ['covel-world'], stargazers_count: 1, license: { spdx_id: 'MIT' },
  };

  // 1. MetadataError during artifact preparation marks the job failed immediately.
  const badEntry = entry({ kind: 'worlds', path: 'worlds/demo', repository: 'invalid repository name' });
  await h.db
    .prepare("INSERT INTO jobs(id,type,kind,revision_id,payload,state,attempts,available,created) VALUES(?,?,?,?,?,'queued',0,0,0)")
    .bind('a'.repeat(64), 'artifact', 'worlds', 'rev-bad', JSON.stringify({ entry: badEntry }))
    .run();
  const metaClaim = await runner.json('/internal/claim', { data: {} });
  await assert.rejects(
    executeJob({ url: 'https://api.covel.cc', claim: metaClaim, fetchImpl: h.fetchImpl, cacheDir }),
    /Trusted task failed/,
  );
  const metaJob = await h.db.prepare('SELECT state, attempts FROM jobs WHERE id=?').bind(metaClaim.job.id).first();
  assert.equal(metaJob.state, 'failed');
  assert.equal(metaJob.attempts, 1);

  // 2. HTTP 4xx API validation error during checkpoint call marks the job failed immediately.
  await runner.json('/internal/enqueue-collection', { data: { kind: 'worlds', round: 'permanent-4xx' } });
  const http4xxClaim = await runner.json('/internal/claim', { data: {} });
  let rejected4xx = 0;
  await assert.rejects(
    executeJob({
      url: 'https://api.covel.cc',
      claim: http4xxClaim,
      cacheDir,
      fetchImpl: async (url, init) => {
        const parsed = new URL(url);
        if (parsed.hostname === 'api.covel.cc') {
          if (parsed.pathname.endsWith('/github/reserve')) await h.unblockGitHub();
          if (parsed.pathname.includes('/checkpoint/')) {
            rejected4xx++;
            return Response.json({ code: 'checkpoint_scope' }, { status: 400 });
          }
          return h.fetchImpl(parsed, init);
        }
        assert.equal(parsed.origin, 'https://api.github.com');
        if (parsed.pathname === '/search/repositories') return Response.json({ incomplete_results: false, total_count: 1, items: [repo] });
        assert.fail(`Unexpected GitHub route ${parsed.pathname}`);
      },
    }),
    /Trusted task failed/,
  );
  assert.equal(rejected4xx, 1);
  const http4xxJob = await h.db.prepare('SELECT state, attempts FROM jobs WHERE id=?').bind(http4xxClaim.job.id).first();
  assert.equal(http4xxJob.state, 'failed');
  assert.equal(http4xxJob.attempts, 1);

  // 3. Unknown task type marks the job failed immediately.
  await h.db
    .prepare("INSERT INTO jobs(id,type,kind,revision_id,payload,state,attempts,available,created) VALUES(?,?,?,?,?,'queued',0,0,0)")
    .bind('b'.repeat(64), 'unknown', 'worlds', null, '{}')
    .run();
  const unknownClaim = await runner.json('/internal/claim', { data: {} });
  await assert.rejects(
    executeJob({ url: 'https://api.covel.cc', claim: unknownClaim, fetchImpl: h.fetchImpl, cacheDir }),
    /Trusted task failed/,
  );
  const unknownJob = await h.db.prepare('SELECT state, attempts FROM jobs WHERE id=?').bind(unknownClaim.job.id).first();
  assert.equal(unknownJob.state, 'failed');
  assert.equal(unknownJob.attempts, 1);

  // 4. Permanent request-construction TypeError (invalid header) is NOT misclassified as retryable.
  const { apiClient } = await import('../scripts/api.mjs');
  const badClient = apiClient({ url: 'https://api.covel.cc', token: 'secret', fetchImpl: async () => { assert.fail('fetch must not run'); } });
  await assert.rejects(
    badClient.request('/internal/claim', { headers: { 'Invalid Header\r\n': 'x' } }),
    (err) => err instanceof TypeError && err.retryable !== true && err.name !== 'ApiTransportError',
  );
});
