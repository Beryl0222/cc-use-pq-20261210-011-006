import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeOpinionFrame } from '../src/capture/frame.js';
import { capture, cli, draft, inspect, numbered, openEvent, opinionBody, opinionOpen, sourcePack } from './support.js';

const dir = await mkdtemp(join(tmpdir(),'reply-review-dual-acceptance-'));
try {
  const sources = join(dir,'catalog.json');
  const captureEvents = join(dir,'case.jsonl');
  const matchedEvents = join(dir,'opinions.jsonl');
  const mismatchEvents = join(dir,'opinions-mismatch.jsonl');
  const wire = join(dir,'journal.rvw');
  const opinions = join(dir,'desk.rvw');
  const mismatch = join(dir,'desk-mismatch.rvw');
  const packet = join(dir,'desk.packet.json');
  await writeFile(sources,JSON.stringify(sourcePack));

  const captureLog = numbered([openEvent(),...draft()]);
  const report = inspect(capture(captureLog));
  const claims = report.drafts[0]!.claims;
  const matched = [opinionOpen(),...opinionBody()];
  const withMismatch = [...matched, {
    type:'review' as const, revision:1, clause:1, claimDigest:claims[0]!.claim.digest,
    basisDigest:'0'.repeat(64), reviewer:'reader', verdict:'accept' as const, note:'依据不符的旧稿',
  }];
  await writeFile(captureEvents,captureLog.map(row=>JSON.stringify(row)).join('\n')+'\n');
  await writeFile(matchedEvents,matched.map((row,index) => JSON.stringify({...row,seq:index+1})).join('\n')+'\n');
  await writeFile(mismatchEvents,withMismatch.map((row,index) => JSON.stringify({...row,seq:index+1})).join('\n')+'\n');

  cli(['encode',captureEvents,wire]);
  const encoded = cli(['encode-opinions',matchedEvents,opinions]);
  assert.equal(encoded.frames,matched.length);
  cli(['encode-opinions',mismatchEvents,mismatch]);

  const clean = cli(['reconcile',wire,sources,opinions,'--chunk','3']);
  assert.deepEqual((clean.summary as {valid:number}).valid,3);
  const held = cli(['reconcile',wire,sources,mismatch,'--chunk','3']);
  const heldSummary = held.summary as {valid:number; contentMismatch:number};
  assert.equal(heldSummary.valid,3);
  assert.equal(heldSummary.contentMismatch,1);

  const issued = cli(['issue',wire,sources,packet,'--opinions',opinions]);
  assert.equal(issued.revision,1);
  const saved = JSON.parse(await readFile(packet,'utf8')) as {
    format:string; capture:{bytes:number}; opinion:{bytes:number};
  };
  assert.equal(saved.format,'review-packet/2');
  assert.equal(saved.capture.bytes,(await readFile(wire)).length);
  assert.equal(saved.opinion.bytes,(await readFile(opinions)).length);

  await appendFile(wire,encodeOpinionFrame({seq:captureLog.length+1,type:'close',reason:'采集收班'}));
  await appendFile(opinions,encodeOpinionFrame({
    seq:matched.length+1,type:'close',reason:'意见录收班',
  }));
  const verified = cli(['verify',wire,sources,packet,'--opinions',opinions,'--chunk','17']);
  assert.equal(verified.verified,true);
  assert.equal(verified.packetSha256,issued.packetSha256);

  console.log(JSON.stringify({committee:'sample',revision:1,verified:verified.verified,
    validOpinions:3,mismatchHeld:heldSummary.contentMismatch,pairedPrefixesPinned:true}));
} finally {
  await rm(dir,{recursive:true,force:true});
}
