import { date, exact, hashField, integer, key, object, oneOf, text } from '../common/value.js';
import { DRAFT_LIMIT, EVENT_LIMIT, type Verdict } from './events.js';

export type OpinionData =
  | {type: 'open'; caseKey: string; asOf: string}
  | {type: 'review'; revision: number; clause: number; claimDigest: string; basisDigest: string;
     reviewer: string; verdict: Verdict; note: string}
  | {type: 'close'; reason: string};

export type OpinionEvent = OpinionData & {seq: number};
type OpinionType = OpinionData['type'];
const EVENT_FIELDS: Record<OpinionType, string[]> = {
  open: ['caseKey', 'asOf'],
  review: ['revision', 'clause', 'claimDigest', 'basisDigest', 'reviewer', 'verdict', 'note'],
  close: ['reason'],
};
const TYPES = Object.keys(EVENT_FIELDS) as OpinionType[];

export function opinionEventOf(value: unknown): OpinionEvent {
  const row = object(value, 'opinion event');
  const type = oneOf(row.type, TYPES, 'opinion event type');
  exact(row, ['seq', 'type', ...EVENT_FIELDS[type]], 'opinion ' + type);
  const seq = integer(row.seq, 1, EVENT_LIMIT, 'opinion sequence');
  if (type === 'open') {
    return {type, seq, caseKey: key(row.caseKey, 'opinion case key'), asOf: date(row.asOf, 'opinion case date')};
  }
  if (type === 'close') return {type, seq, reason: text(row.reason, 512, 'opinion close reason')};
  return {
    type, seq,
    revision: integer(row.revision, 1, DRAFT_LIMIT, 'opinion draft revision'),
    clause: integer(row.clause, 1, 256, 'opinion clause ordinal'),
    claimDigest: hashField(row.claimDigest, 'reviewed claim digest'),
    basisDigest: hashField(row.basisDigest, 'reviewed basis digest'),
    reviewer: key(row.reviewer, 'reviewer'),
    verdict: oneOf(row.verdict, ['accept', 'return'] as const, 'review verdict'),
    note: text(row.note, 2048, 'review note'),
  };
}
