import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFrame, encodeOpinionFrame } from '../src/capture/frame.js';
import { basisDigest } from '../src/evidence/assessment.js';
import { assessReadiness, makePacket, selectPacket, verifyPacket } from '../src/review/handoff.js';
import { reconcileOpinions } from '../src/review/reconcile.js';
import {
  capture, catalog, draft, fullReview, hasCode, inspect, inspectOpinions, numbered, numberedOpinions,
  opinionBody, opinionCapture, opinionOpen, openEvent, validText,
} from './support.js';

function pairedCapture(events = [openEvent(),...draft()]) {
  const log = numbered(events);
  const bytes = capture(log);
  return {bytes,report:inspect(bytes)};
}

test('opinion sequences are independent of capture sequences and arrive in any order', () => {
  const captureLog = [openEvent(),...draft()];
  const opinions = [opinionOpen(),...opinionBody()];
  const captureBytes = capture(numbered(captureLog));
  const opinionBytes = opinionCapture(numberedOpinions(opinions));
  const captureReport = inspect(captureBytes);
  const opinionReport = inspectOpinions(opinionBytes);
  assert.equal(captureReport.lastSequence,captureLog.length);
  assert.equal(opinionReport.lastSequence,opinions.length);
  const reconciliation = reconcileOpinions(captureReport,opinionReport);
  assert.deepEqual(reconciliation.summary,
    {pending:0,missingBasis:0,contentMismatch:0,invalid:0,valid:3});
  assert.deepEqual(reconciliation.opinions.map(item => item.state),['valid','valid','valid']);
});

test('opinions arriving before the capture are held pending until the claim is complete', () => {
  const opinions = numberedOpinions([opinionOpen(),...opinionBody()]);
  const opinionReport = inspectOpinions(opinionCapture(opinions));
  const early = reconcileOpinions(inspect(capture(numbered([openEvent()])),7,true),opinionReport);
  assert.deepEqual(early.opinions.map(item => item.state),['pending','pending','pending']);
  assert.deepEqual(early.summary,{pending:3,missingBasis:0,contentMismatch:0,invalid:0,valid:0});
  const half = inspect(capture(numbered([openEvent(),{type:'begin',revision:1,author:'assistant'},
    {type:'append',revision:1,part:1,body:validText.slice(0,validText.indexOf('@')+1)}])),7,true);
  const stillPending = reconcileOpinions(half,opinionReport);
  assert.equal(stillPending.summary.pending,3);
  const complete = reconcileOpinions(inspect(capture(numbered([openEvent(),...draft()]))),opinionReport);
  assert.equal(complete.summary.valid,3);
});

test('a closed capture distinguishes never-received basis, content mismatch and invalid opinions', () => {
  const log = numbered([openEvent(),...draft()]);
  const report = inspect(capture(log));
  const claims = report.drafts[0]!.claims;
  const digest = (index: number) => claims[index]!.claim.digest;
  const basis = (index: number) => basisDigest(claims[index]!);
  const opinions = numberedOpinions([
    opinionOpen(),...opinionBody(),
    {type:'review',revision:1,clause:1,claimDigest:digest(0),basisDigest:'b'.repeat(64),
      reviewer:'reader',verdict:'accept',note:'依据不符'},
    {type:'review',revision:1,clause:2,claimDigest:'c'.repeat(64),basisDigest:basis(1),
      reviewer:'reader',verdict:'accept',note:'内容不符'},
    {type:'review',revision:9,clause:1,claimDigest:digest(0),basisDigest:basis(0),
      reviewer:'reader',verdict:'accept',note:'错版'},
  ]);
  const opinionReport = inspectOpinions(opinionCapture(opinions));
  const closed = inspect(capture(numbered([openEvent(),...draft(),{type:'close',reason:'收班'}])));
  const recon = reconcileOpinions(closed,opinionReport);
  assert.deepEqual(recon.opinions.map(item => [item.clause,item.state]),
    [[1,'valid'],[2,'valid'],[3,'valid'],[1,'content-mismatch'],[2,'content-mismatch'],[1,'missing-basis']]);
  assert.deepEqual(recon.opinions[3]!.reasons,['basis-differs']);
  assert.deepEqual(recon.opinions[4]!.reasons,['claim-content-differs']);
  assert.deepEqual(recon.summary,{pending:0,missingBasis:1,contentMismatch:2,invalid:0,valid:3});
  const state = assessReadiness(closed.case,closed.drafts[0],recon);
  assert.equal(state.ready,false);
  assert.deepEqual(state.mismatchedClauses,[1,2]);
  assert.throws(() => makePacket(closed,catalog().digest,{opinions:recon}),hasCode('packet-blocked'));
});

test('before the capture closes an unresolved claim is pending, not permanently missing', () => {
  const opinions = numberedOpinions([opinionOpen(),...opinionBody().slice(0,2)]);
  const opinionReport = inspectOpinions(opinionCapture(opinions));
  const openReport = inspect(capture(numbered([openEvent(),...draft()])));
  const recon = reconcileOpinions(openReport,opinionReport);
  const state = assessReadiness(openReport.case,openReport.drafts[0],recon);
  assert.equal(state.ready,false);
  assert.deepEqual(state.reasons,['pending-opinions']);
  assert.deepEqual(state.pendingClauses,[3]);
  const closedCapture = inspect(capture(numbered([openEvent(),...draft(),{type:'close',reason:'收班'}])));
  const finalState = assessReadiness(closedCapture.case,closedCapture.drafts[0],
    reconcileOpinions(closedCapture,inspectOpinions(opinionCapture(numberedOpinions(
      [opinionOpen(),...opinionBody().slice(0,2),{type:'close',reason:'意见录收班'}])))));
  assert.deepEqual(finalState.reasons,['unreviewed-claims']);
  assert.deepEqual(finalState.unreviewedClauses,[3]);
});

test('duplicate opinion handoff differs from a sequence rewritten in place', () => {
  const opinions = numberedOpinions([opinionOpen(),...opinionBody()]);
  const original = opinionCapture(opinions);
  const replay = encodeOpinionFrame(opinions[3]!);
  const repeated = inspectOpinions(Buffer.concat([original,replay]));
  assert.equal(repeated.record.repeatedFrames,1);
  assert.equal(repeated.record.frames,5);
  assert.equal(repeated.lastSequence,4);
  const rewritten = encodeOpinionFrame({...opinions[3]!,verdict:'return',note:'改判'});
  assert.throws(() => inspectOpinions(Buffer.concat([original,rewritten])),hasCode('sequence-conflict',original.length));
});

test('packet pins each side and rechecks them independently after both continue', () => {
  const captureLog = numbered([openEvent(),...draft()]);
  const opinionLog = numberedOpinions([opinionOpen(),...opinionBody()]);
  const captureBytes = capture(captureLog);
  const opinionBytes = opinionCapture(opinionLog);
  const report = inspect(captureBytes);
  const recon = reconcileOpinions(report,inspectOpinions(opinionBytes));
  const packet = makePacket(report,catalog().digest,{opinions:recon});
  assert.equal(packet.format,'review-packet/2');
  if (packet.format !== 'review-packet/2') assert.fail('expected a paired packet');
  assert.equal(packet.opinion.bytes,opinionBytes.length);
  const selected = selectPacket(packet);
  assert.equal(selected.bytes,captureBytes.length);
  assert.equal(selected.opinion!.bytes,opinionBytes.length);
  assert.deepEqual(verifyPacket(report,catalog().digest,packet,recon),packet);
  const moreCapture = Buffer.concat([captureBytes,encodeFrame({seq:captureLog.length+1,type:'close',reason:'收班'})]);
  assert.throws(() => verifyPacket(inspect(moreCapture,7,true),catalog().digest,packet,recon),hasCode('packet-capture'));
  const moreOpinion = Buffer.concat([opinionBytes,encodeOpinionFrame({seq:opinionLog.length+1,type:'close',reason:'意见录收班'})]);
  assert.throws(() => verifyPacket(report,catalog().digest,packet,
    reconcileOpinions(report,inspectOpinions(moreOpinion))),hasCode('packet-replay'));
});

test('chunking and concatenation order do not change the same paired inputs', () => {
  const captureBytes = capture(numbered([openEvent(),...draft()]));
  const opinionBytes = opinionCapture(numberedOpinions([opinionOpen(),...opinionBody()]));
  const wide = inspectOpinions(opinionBytes,opinionBytes.length);
  for (const width of [1,3,7,23]) assert.deepEqual(inspectOpinions(opinionBytes,width),wide);
  const wideCapture = inspect(captureBytes);
  for (const width of [1,5,64]) assert.deepEqual(inspect(captureBytes,width),wideCapture);
  const first = reconcileOpinions(wideCapture,wide);
  const reopened = reconcileOpinions(inspect(captureBytes,1),inspectOpinions(opinionBytes,2));
  assert.deepEqual(reopened,first);
});

test('self-review is invalid regardless of arrival order', () => {
  const opinions = [opinionOpen(),...opinionBody()];
  const self = {...opinions[1]!,reviewer:'assistant'};
  const opinionLog = numberedOpinions([opinions[0]!,self,...opinions.slice(2)]);
  const opinionReport = inspectOpinions(opinionCapture(opinionLog));
  const report = inspect(capture(numbered([openEvent(),...draft()])));
  const recon = reconcileOpinions(report,opinionReport);
  assert.equal(recon.opinions[0]!.state,'invalid');
  assert.deepEqual(recon.opinions[0]!.reasons,['self-review']);
  assert.equal(assessReadiness(report.case,report.drafts[0],recon).ready,false);
});

test('an item whose two fragments are only half received stays pending', () => {
  const full = [openEvent(),...draft()];
  const base = inspect(capture(numbered(full)));
  const opinions = numberedOpinions([opinionOpen(),...opinionBody()]);
  const opinionReport = inspectOpinions(opinionCapture(opinions));
  const split = validText.indexOf('@')+1;
  const half = inspect(capture(numbered([
    openEvent(),{type:'begin',revision:1,author:'assistant'},
    {type:'append',revision:1,part:1,body:validText.slice(0,split)},
  ])),1,true);
  const early = reconcileOpinions(half,opinionReport);
  assert.deepEqual(early.opinions.map(item => item.state),['pending','pending','pending']);
  assert.deepEqual(early.opinions[0]!.reasons,['draft-not-sealed']);
  const later = reconcileOpinions(base,opinionReport);
  assert.deepEqual(later.opinions.map(item => item.state),['valid','valid','valid']);
});

test('a partial opinion tail is readable for inspection but never enters a packet', () => {
  const captureBytes = capture(numbered([openEvent(),...draft()]));
  const opinionBytes = opinionCapture(numberedOpinions([opinionOpen(),...opinionBody()]));
  const report = inspect(captureBytes);
  const partial = inspectOpinions(opinionBytes.subarray(0,opinionBytes.length-1),7,true);
  assert.ok(partial.framing.partialBytes > 0);
  const recon = reconcileOpinions(report,partial);
  assert.equal(recon.framing.partialBytes,partial.framing.partialBytes);
  assert.throws(() => inspectOpinions(opinionBytes.subarray(0,opinionBytes.length-1),7),hasCode('truncated'));
  assert.throws(() => makePacket(report,catalog().digest,{opinions:recon}),hasCode('packet-partial'));
});

test('a single-capture case remains usable without an opinion record', () => {
  const log = numbered([openEvent(),...draft(),...fullReview([openEvent(),...draft()])]);
  const report = inspect(capture(log));
  const packet = makePacket(report,catalog().digest);
  assert.equal(packet.format,'review-packet/1');
  assert.equal(Object.hasOwn(packet,'opinion'),false);
  assert.deepEqual(verifyPacket(report,catalog().digest,packet),packet);
  assert.equal(assessReadiness(report.case,report.drafts[0]).ready,true);
});
