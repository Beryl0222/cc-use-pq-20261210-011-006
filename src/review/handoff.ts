import { CAPTURE_LIMIT } from '../capture/frame.js';
import { canonical, equalHash, exact, fail, hashField, integer, object, sha256 } from '../common/value.js';
import { type AssessedClaim, basisDigest, claimBasis } from '../evidence/assessment.js';
import type { Decision, DraftView } from '../reply/draft.js';
import { AnswerOrigins, type WireOrigin } from './traceback.js';
import type { CaseHeader, CapturePrefix, JournalReport } from './journal.js';
import { type Reconciliation, effectiveReviews, opinionsFor } from './reconcile.js';

const FORMAT = 'review-packet/1';
const FORMAT_DUAL = 'review-packet/2';

export interface Readiness {
  ready: boolean;
  reasons: string[];
  missingTopics: string[];
  returnedClauses: number[];
  unreviewedClauses: number[];
  invalidClauses: number[];
  pendingClauses: number[];
  mismatchedClauses: number[];
  invalidOpinions: number[];
}

export function assessReadiness(
  header: CaseHeader | null,
  draft: DraftView | undefined,
  opinions: Reconciliation | null = null,
): Readiness {
  const reasons: string[] = [];
  const missingTopics: string[] = [];
  const returnedClauses: number[] = [];
  const unreviewedClauses: number[] = [];
  const invalidClauses: number[] = [];
  const pendingClauses: number[] = [];
  const mismatchedClauses: number[] = [];
  const invalidOpinions: number[] = [];
  if (!header) reasons.push('case-not-open');
  if (!draft) reasons.push('no-draft');
  else if (draft.state !== 'sealed') reasons.push('draft-not-sealed');

  if (header && draft?.state === 'sealed') {
    const topics = new Set(draft.claims.map(item => item.claim.topic));
    const decisions = new Map(effectiveReviews(draft, opinions).map(review => [review.ordinal,review]));
    const opinionsOpen = opinions !== null && opinions.status !== 'closed';
    for (const topic of header.topics) {
      if (!topics.has(topic.name)) missingTopics.push(topic.name);
    }
    for (const entry of draft.claims) {
      const ordinal = entry.claim.ordinal;
      if (entry.issues.length) invalidClauses.push(ordinal);
      const related = opinionsFor(opinions,draft.revision,ordinal);
      if (related.some(item => item.state === 'pending')) pendingClauses.push(ordinal);
      if (related.some(item => item.state === 'content-mismatch')) mismatchedClauses.push(ordinal);
      if (related.some(item => item.state === 'invalid')) invalidOpinions.push(ordinal);
      const decision = decisions.get(ordinal);
      if (!decision) {
        if (opinionsOpen) pendingClauses.push(ordinal);
        else unreviewedClauses.push(ordinal);
      } else if (decision.verdict === 'return') returnedClauses.push(ordinal);
    }
  }
  if (missingTopics.length) reasons.push('missing-topics');
  if (invalidClauses.length) reasons.push('unresolved-evidence');
  if (returnedClauses.length) reasons.push('returned-claims');
  if (unreviewedClauses.length) reasons.push('unreviewed-claims');
  if (pendingClauses.length) reasons.push('pending-opinions');
  if (mismatchedClauses.length) reasons.push('opinion-content-mismatch');
  if (invalidOpinions.length) reasons.push('invalid-opinions');
  const ordered = (values: number[]) => [...new Set(values)].sort((a,b) => a - b);
  return {
    ready:reasons.length === 0, reasons, missingTopics, returnedClauses:ordered(returnedClauses),
    unreviewedClauses:ordered(unreviewedClauses), invalidClauses:ordered(invalidClauses),
    pendingClauses:ordered(pendingClauses), mismatchedClauses:ordered(mismatchedClauses),
    invalidOpinions:ordered(invalidOpinions),
  };
}

interface PacketClaim {
  statement: AssessedClaim;
  review: Decision;
  answerFrames: WireOrigin[];
}

interface DualPacketClaim extends PacketClaim {
  basisDigest: string;
  basis: ReturnType<typeof claimBasis>;
}

export const PACKET_CAPTURE_FIELDS = ['bytes', 'sha256', 'frames', 'repeatedFrames'] as const;

export interface PacketBody {
  format: typeof FORMAT;
  sourcePackSha256: string;
  capture: CapturePrefix;
  case: CaseHeader;
  revision: number;
  author: string;
  claims: PacketClaim[];
}

export interface DualPacketBody {
  format: typeof FORMAT_DUAL;
  sourcePackSha256: string;
  capture: CapturePrefix;
  opinion: CapturePrefix;
  case: CaseHeader;
  revision: number;
  author: string;
  claims: DualPacketClaim[];
}

export type ReviewPacket = (PacketBody | DualPacketBody) & {packetSha256: string};

interface PacketOptions {
  opinions?: Reconciliation | null;
  revision?: number;
}

export function makePacket(
  report: JournalReport,
  sourcePackSha256: string,
  options: number | PacketOptions = {},
): ReviewPacket {
  const settings: PacketOptions = typeof options === 'number' ? {revision:options} : options;
  const opinions = settings.opinions ?? null;
  if (report.framing.partialBytes) fail('packet-partial','a partial capture tail cannot be included in a packet');
  if (opinions?.framing.partialBytes) fail('packet-partial','a partial opinion tail cannot be included in a packet');
  const draft = settings.revision === undefined
    ? report.drafts.at(-1)
    : report.drafts.find(candidate => candidate.revision === settings.revision);
  const state = assessReadiness(report.case,draft,opinions);
  if (!state.ready || !draft || !report.case) fail('packet-blocked',canonical(state));
  const decisions = new Map(effectiveReviews(draft,opinions).map(review => [review.ordinal,review]));
  const origins = new AnswerOrigins(draft.fragments);
  const statementOf = (statement: AssessedClaim) => ({
    statement,
    review:decisions.get(statement.claim.ordinal)!,
    answerFrames:origins.trace({start:statement.claim.start,end:statement.claim.end}),
  });
  if (!opinions) {
    const body: PacketBody = {
      format:FORMAT, sourcePackSha256, capture:report.capture, case:report.case,
      revision:draft.revision,author:draft.author,claims:draft.claims.map(statementOf),
    };
    return {...body,packetSha256:sha256(canonical(body))};
  }
  const body: DualPacketBody = {
    format:FORMAT_DUAL, sourcePackSha256, capture:report.capture, opinion:opinions.record,
    case:report.case, revision:draft.revision,author:draft.author,
    claims:draft.claims.map(statement => ({
      ...statementOf(statement),
      basisDigest:basisDigest(statement),
      basis:claimBasis(statement),
    })),
  };
  return {...body,packetSha256:sha256(canonical(body))};
}

export interface PacketSelector {
  bytes: number;
  sha256: string;
  sourcePackSha256: string;
  revision: number;
  opinion: {bytes:number; sha256:string; frames:number; repeatedFrames:number} | null;
}

function capturePrefix(value: unknown, label: string): {bytes:number; sha256:string; frames:number; repeatedFrames:number} {
  const capture = object(value,label);
  exact(capture,[...PACKET_CAPTURE_FIELDS],label);
  return {
    bytes:integer(capture.bytes,1,CAPTURE_LIMIT,label + ' bytes'),
    sha256:hashField(capture.sha256,label + ' digest'),
    frames:integer(capture.frames,1,CAPTURE_LIMIT,label + ' frames'),
    repeatedFrames:integer(capture.repeatedFrames,0,CAPTURE_LIMIT,label + ' repeated frames'),
  };
}

export function selectPacket(value: unknown): PacketSelector {
  const packet = object(value,'review packet');
  const format = packet.format === FORMAT ? FORMAT
    : packet.format === FORMAT_DUAL ? FORMAT_DUAL
    : null;
  if (!format) fail('packet-version','unsupported review packet format');
  exact(packet,format === FORMAT_DUAL
    ? ['format','sourcePackSha256','capture','opinion','case','revision','author','claims','packetSha256']
    : ['format','sourcePackSha256','capture','case','revision','author','claims','packetSha256'],
    'review packet');
  const {packetSha256, ...body} = packet;
  if (!equalHash(sha256(canonical(body)),hashField(packetSha256,'packet digest'))) {
    fail('packet-digest','review packet has been modified');
  }
  const capture = capturePrefix(packet.capture,'capture prefix');
  const opinion = format === FORMAT_DUAL ? capturePrefix(packet.opinion,'opinion prefix') : null;
  return {
    bytes:capture.bytes,
    sha256:capture.sha256,
    sourcePackSha256:hashField(packet.sourcePackSha256,'source pack digest'),
    revision:integer(packet.revision,1,64,'packet revision'),
    opinion,
  };
}

export function verifyPacket(
  report: JournalReport,
  sourcePackSha256: string,
  packet: unknown,
  opinions: Reconciliation | null = null,
): ReviewPacket {
  const selector = selectPacket(packet);
  if (!equalHash(sourcePackSha256,selector.sourcePackSha256)) fail('packet-catalog','wrong source pack for this packet');
  if (report.capture.bytes !== selector.bytes || !equalHash(report.capture.sha256,selector.sha256)) {
    fail('packet-capture','the capture prefix differs from the issued input');
  }
  const expected = makePacket(report,sourcePackSha256,{revision:selector.revision,opinions});
  if (canonical(expected) !== canonical(packet)) {
    fail('packet-replay','packet differs from the reconstructed claims, review decisions or source evidence');
  }
  return expected;
}
