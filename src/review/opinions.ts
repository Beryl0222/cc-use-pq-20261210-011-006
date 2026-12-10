import { createHash } from 'node:crypto';
import { type OpinionEvent, opinionEventOf } from '../capture/opinion.js';
import { type Verdict } from '../capture/events.js';
import { CAPTURE_LIMIT, encodeOpinionFrame, type Frame, FrameReader, type FramingProgress, OPINION_MAGIC } from '../capture/frame.js';
import { canonical, fail, FormatError, sha256 } from '../common/value.js';
import type { CaseScope } from '../evidence/catalog.js';
import type { CapturePrefix } from './journal.js';

const PHYSICAL_FRAME_LIMIT = 32_768;

export interface OpinionHeader extends CaseScope {}

export interface OpinionEntry {
  seq: number;
  revision: number;
  clause: number;
  claimDigest: string;
  basisDigest: string;
  reviewer: string;
  verdict: Verdict;
  note: string;
  frameStart: number;
  frameEnd: number;
}

export interface OpinionReport {
  case: OpinionHeader | null;
  status: 'awaiting-open' | 'open' | 'closed';
  lastSequence: number;
  closeReason: string | null;
  opinions: OpinionEntry[];
  record: CapturePrefix;
  framing: FramingProgress;
}

export class OpinionJournal {
  private readonly entries: OpinionEntry[] = [];
  private readonly accepted: string[] = [];
  private inputCase: OpinionHeader | null = null;
  private closed: string | null = null;

  apply(event: OpinionEvent, frame: Frame): 'accepted' | 'duplicate' {
    const fingerprint = sha256(canonical(event));
    if (event.seq <= this.accepted.length) {
      if (this.accepted[event.seq - 1] !== fingerprint) {
        fail('sequence-conflict', 'retransmitted opinion sequence has different contents', frame.start);
      }
      return 'duplicate';
    }
    if (event.seq !== this.accepted.length + 1) fail('sequence-gap', 'opinion sequence is not consecutive', frame.start);
    if (this.closed !== null) fail('journal-closed', 'a closed opinion record cannot take new events', frame.start);
    if (!this.inputCase && event.type !== 'open') fail('case-not-open', 'the first opinion event must open the case', frame.start);
    this.applyNew(event, frame);
    this.accepted.push(fingerprint);
    return 'accepted';
  }

  view(): Omit<OpinionReport,'record'|'framing'> {
    return {
      case: this.inputCase ? structuredClone(this.inputCase) : null,
      status: this.closed !== null ? 'closed' : this.inputCase ? 'open' : 'awaiting-open',
      lastSequence: this.accepted.length,
      closeReason: this.closed,
      opinions: this.entries.map(entry => ({...entry})),
    };
  }

  private applyNew(event: OpinionEvent, frame: Frame): void {
    switch (event.type) {
      case 'open': {
        if (this.inputCase) fail('case-already-open', 'an opinion record may contain one case', frame.start);
        this.inputCase = {caseKey: event.caseKey, asOf: event.asOf};
        break;
      }
      case 'close': {
        this.closed = event.reason;
        break;
      }
      case 'review': {
        this.entries.push({
          seq: event.seq, revision: event.revision, clause: event.clause,
          claimDigest: event.claimDigest, basisDigest: event.basisDigest,
          reviewer: event.reviewer, verdict: event.verdict, note: event.note,
          frameStart: frame.start, frameEnd: frame.end,
        });
        break;
      }
    }
  }
}

export class OpinionReader {
  private readonly journal: OpinionJournal;
  private readonly wire: FrameReader;
  private readonly hash = createHash('sha256');
  private inputBytes = 0;
  private frames = 0;
  private duplicates = 0;

  constructor() {
    this.journal = new OpinionJournal();
    this.wire = new FrameReader(frame => this.onFrame(frame), OPINION_MAGIC);
  }

  append(bytes: Buffer): void {
    this.inputBytes += bytes.length;
    if (this.inputBytes > CAPTURE_LIMIT) fail('capture-size', 'opinion record exceeds its byte limit');
    this.wire.push(bytes);
  }

  finish(allowPartial = false): OpinionReport {
    const framing = this.wire.finish(allowPartial);
    return {...this.journal.view(),framing,record:{
      bytes:framing.nextOffset, sha256:this.hash.digest('hex'), frames:this.frames, repeatedFrames:this.duplicates,
    }};
  }

  private onFrame(frame: Frame): void {
    if (this.frames >= PHYSICAL_FRAME_LIMIT) fail('frame-count', 'too many physical frames', frame.start);
    try {
      const event = opinionEventOf(frame.value);
      if (this.journal.apply(event,frame) === 'duplicate') this.duplicates++;
    } catch (error) {
      if (error instanceof FormatError && error.at === undefined) {
        throw new FormatError(error.code,error.message,frame.start);
      }
      throw error;
    }
    this.hash.update(frame.raw);
    this.frames++;
  }
}
