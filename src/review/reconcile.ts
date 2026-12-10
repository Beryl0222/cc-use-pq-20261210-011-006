import type { Verdict } from '../capture/events.js';
import { fail } from '../common/value.js';
import { type AssessedClaim, basisDigest } from '../evidence/assessment.js';
import type { Decision, DraftView } from '../reply/draft.js';
import type { JournalReport } from './journal.js';
import type { OpinionEntry, OpinionReport } from './opinions.js';

export type OpinionState = 'pending' | 'missing-basis' | 'content-mismatch' | 'invalid' | 'valid';

export interface ReconciledClaim {
  ordinal: number;
  topic: string;
  text: string;
  digest: string;
}

export interface ReconciledOpinion {
  seq: number;
  revision: number;
  clause: number;
  reviewer: string;
  verdict: Verdict;
  note: string;
  state: OpinionState;
  reasons: string[];
  claim: ReconciledClaim | null;
  expectedBasis: string | null;
  receivedBasis: string;
  frameStart: number;
  frameEnd: number;
}

export interface ReconciliationSummary {
  pending: number;
  missingBasis: number;
  contentMismatch: number;
  invalid: number;
  valid: number;
}

export interface Reconciliation {
  record: OpinionReport['record'];
  case: OpinionReport['case'];
  status: OpinionReport['status'];
  lastSequence: number;
  closeReason: string | null;
  framing: OpinionReport['framing'];
  captureFinal: boolean;
  opinions: ReconciledOpinion[];
  summary: ReconciliationSummary;
}

function draftFor(report: JournalReport, revision: number): DraftView | undefined {
  return report.drafts.find(draft => draft.revision === revision);
}

function sealedClaim(draft: DraftView, ordinal: number): AssessedClaim | undefined {
  const entry = draft.claims[ordinal - 1];
  return entry && entry.claim.ordinal === ordinal ? entry : undefined;
}

function classify(report: JournalReport, entry: OpinionEntry): ReconciledOpinion {
  const base: ReconciledOpinion = {
    seq: entry.seq, revision: entry.revision, clause: entry.clause, reviewer: entry.reviewer,
    verdict: entry.verdict, note: entry.note, state: 'pending', reasons: [],
    claim: null, expectedBasis: null, receivedBasis: entry.basisDigest,
    frameStart: entry.frameStart, frameEnd: entry.frameEnd,
  };
  const draft = draftFor(report, entry.revision);
  const captureFinal = report.status === 'closed' && report.framing.partialBytes === 0;

  if (draft && draft.author === entry.reviewer) {
    return {...base, state: 'invalid', reasons: ['self-review']};
  }
  if (!report.case) {
    if (captureFinal) return {...base, state: 'missing-basis', reasons: ['case-never-received']};
    return {...base, state: 'pending', reasons: ['case-not-received']};
  }
  if (!draft) {
    if (captureFinal) return {...base, state: 'missing-basis', reasons: ['draft-never-received']};
    return {...base, state: 'pending', reasons: ['draft-not-received']};
  }
  if (draft.state === 'writing') {
    return {...base, state: 'pending', reasons: ['draft-not-sealed']};
  }
  if (draft.state === 'abandoned') {
    return {...base, state: 'missing-basis', reasons: ['draft-abandoned']};
  }
  const entryClaim = sealedClaim(draft, entry.clause);
  if (!entryClaim) {
    return {...base, state: 'missing-basis', reasons: ['clause-never-received']};
  }
  const claim: ReconciledClaim = {
    ordinal: entryClaim.claim.ordinal, topic: entryClaim.claim.topic,
    text: entryClaim.claim.text, digest: entryClaim.claim.digest,
  };
  const expectedBasis = basisDigest(entryClaim);
  if (entryClaim.claim.digest !== entry.claimDigest) {
    return {...base, claim, expectedBasis, state: 'content-mismatch', reasons: ['claim-content-differs']};
  }
  if (expectedBasis !== entry.basisDigest) {
    return {...base, claim, expectedBasis, state: 'content-mismatch', reasons: ['basis-differs']};
  }
  if (entry.verdict === 'accept' && entryClaim.issues.length) {
    return {...base, claim, expectedBasis, state: 'invalid', reasons: ['accept-without-valid-basis']};
  }
  const captureDecision = draft.activeReviews.find(review => review.ordinal === entry.clause);
  if (captureDecision && captureDecision.claimDigest === entry.claimDigest &&
      captureDecision.verdict !== entry.verdict) {
    return {...base, claim, expectedBasis, state: 'content-mismatch', reasons: ['conflicts-with-capture-review']};
  }
  return {...base, claim, expectedBasis, state: 'valid', reasons: []};
}

export function reconcileOpinions(report: JournalReport, opinions: OpinionReport): Reconciliation {
  if (report.case && opinions.case &&
      (report.case.caseKey !== opinions.case.caseKey || report.case.asOf !== opinions.case.asOf)) {
    fail('opinion-case', 'the opinion record belongs to a different case reference');
  }
  const reconciled = opinions.opinions.map(entry => classify(report, entry));
  const summary: ReconciliationSummary = {
    pending: 0, missingBasis: 0, contentMismatch: 0, invalid: 0, valid: 0,
  };
  for (const entry of reconciled) {
    if (entry.state === 'pending') summary.pending++;
    else if (entry.state === 'missing-basis') summary.missingBasis++;
    else if (entry.state === 'content-mismatch') summary.contentMismatch++;
    else if (entry.state === 'invalid') summary.invalid++;
    else summary.valid++;
  }
  return {
    record: {...opinions.record},
    case: opinions.case ? {...opinions.case} : null,
    status: opinions.status,
    lastSequence: opinions.lastSequence,
    closeReason: opinions.closeReason,
    framing: {...opinions.framing},
    captureFinal: report.status === 'closed' && report.framing.partialBytes === 0,
    opinions: reconciled,
    summary,
  };
}

export function opinionsFor(
  opinions: Reconciliation | null,
  revision: number,
  clause?: number,
): ReconciledOpinion[] {
  if (!opinions) return [];
  return opinions.opinions.filter(entry =>
    entry.revision === revision && (clause === undefined || entry.clause === clause));
}

export function toDecision(entry: ReconciledOpinion): Decision {
  return {
    seq: entry.seq, ordinal: entry.clause, claimDigest: entry.claim!.digest,
    reviewer: entry.reviewer, verdict: entry.verdict, note: entry.note,
    frameStart: entry.frameStart,
  };
}

export function effectiveReviews(
  draft: DraftView,
  opinions: Reconciliation | null,
): Decision[] {
  const byOrdinal = new Map<number,Decision>(draft.activeReviews.map(review => [review.ordinal,review]));
  if (opinions) {
    for (const entry of opinions.opinions) {
      if (entry.revision !== draft.revision || entry.state !== 'valid') continue;
      const claim = sealedClaim(draft,entry.clause);
      if (!claim || claim.claim.digest !== entry.claim!.digest) continue;
      byOrdinal.set(entry.clause,toDecision(entry));
    }
  }
  return [...byOrdinal.values()].sort((a,b) => a.ordinal - b.ordinal);
}

export function effectiveReview(
  draft: DraftView,
  ordinal: number,
  opinions: Reconciliation | null,
): Decision | null {
  return effectiveReviews(draft,opinions).find(review => review.ordinal === ordinal) ?? null;
}
