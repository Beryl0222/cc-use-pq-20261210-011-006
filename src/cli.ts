import { fail, FormatError, integer } from './common/value.js';
import {
  atomicNewFile, encodeEvents, encodeOpinions, PACKET_BYTE_LIMIT, readCatalog, readJournal, readJson, readOpinions,
} from './io/files.js';
import { assessReadiness, makePacket, selectPacket, verifyPacket } from './review/handoff.js';

import { compareDrafts } from './review/compare.js';
import { type Reconciliation, reconcileOpinions } from './review/reconcile.js';
import { locateClaim } from './review/traceback.js';

const USAGE = [
  'Usage:',
  '  reply-review encode EVENTS.jsonl CAPTURE.rvw',
  '  reply-review encode-opinions EVENTS.jsonl OPINIONS.rvw',
  '  reply-review inspect CAPTURE.rvw SOURCES.json [--opinions OPINIONS.rvw] [--chunk BYTES]',
  '  reply-review locate CAPTURE.rvw SOURCES.json --revision N --clause N [--opinions OPINIONS.rvw] [--chunk BYTES]',
  '  reply-review compare CAPTURE.rvw SOURCES.json --before N --after N [--opinions OPINIONS.rvw] [--chunk BYTES]',
  '  reply-review issue CAPTURE.rvw SOURCES.json PACKET.json [--revision N] [--opinions OPINIONS.rvw] [--chunk BYTES]',
  '  reply-review verify CAPTURE.rvw SOURCES.json PACKET.json [--opinions OPINIONS.rvw] [--chunk BYTES]',
  '  reply-review reconcile CAPTURE.rvw SOURCES.json OPINIONS.rvw [--chunk BYTES]',
].join('\n');

type Command = 'inspect' | 'issue' | 'verify' | 'locate' | 'compare' | 'reconcile';

interface Options {
  capture: string;
  sources: string;
  packet?: string;
  opinions?: string;
  chunk: number;
  revision?: number;
  clause?: number;
  before?: number;
  after?: number;
}

function optionInteger(raw: string | undefined, limit: number, label: string): number {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) fail('usage','expected a positive integer for ' + label);
  return integer(Number(raw),1,limit,label);
}

function paths(values: readonly string[], count: number): string[] {
  const leading = values.slice(0,count);
  if (leading.length !== count || leading.some(value => !value || value.startsWith('--'))) {
    fail('usage','required input and output paths are missing');
  }
  return leading;
}

function options(command: Command, args: readonly string[]): Options {
  const count = command === 'issue' || command === 'verify' || command === 'reconcile' ? 3 : 2;
  const [capture,sources,packet] = paths(args,count);
  const result: Options = {capture:capture!,sources:sources!,packet,chunk:4096};
  const seen = new Set<string>();
  for (let index = count; index < args.length; index += 2) {
    const flag = args[index]!;
    if (seen.has(flag)) fail('usage','repeated option ' + flag);
    seen.add(flag);
    if (flag === '--chunk') {
      result.chunk = optionInteger(args[index+1],65536,flag);
    } else if (flag === '--revision' && (command === 'issue' || command === 'locate')) {
      result.revision = optionInteger(args[index+1],64,flag);
    } else if (flag === '--clause' && command === 'locate') {
      result.clause = optionInteger(args[index+1],256,flag);
    } else if ((flag === '--before' || flag === '--after') && command === 'compare') {
      const key = flag === '--before' ? 'before' : 'after';
      result[key] = optionInteger(args[index+1],64,flag);
    } else if (flag === '--opinions' && command !== 'reconcile') {
      const value = args[index+1];
      if (!value || value.startsWith('--')) fail('usage','--opinions needs a path');
      result.opinions = value;
    } else {
      fail('usage','unexpected option ' + flag);
    }
  }
  if (command === 'locate' && (!result.revision || !result.clause)) {
    fail('usage','locate needs both --revision and --clause');
  }
  if (command === 'compare' && (!result.before || !result.after)) {
    fail('usage','compare needs both --before and --after');
  }
  return result;
}

function json(value: unknown): void {
  process.stdout.write(JSON.stringify(value,null,2) + '\n');
}

async function loadOpinions(
  path: string,
  chunk: number,
  report: Parameters<typeof reconcileOpinions>[0],
  allowPartial = false,
): Promise<Reconciliation> {
  const opinions = await readOpinions(path,{chunkSize:chunk,allowPartial});
  return reconcileOpinions(report,opinions);
}

async function run(args: string[]): Promise<void> {
  const [command,...rest] = args;
  if (command === '--help' && !rest.length) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (command === 'encode') {
    const [input,output] = paths(rest,2);
    if (rest.length !== 2) fail('usage','encode expects only the events file and output path');
    json(await encodeEvents(input!,output!));
    return;
  }
  if (command === 'encode-opinions') {
    const [input,output] = paths(rest,2);
    if (rest.length !== 2) fail('usage','encode-opinions expects only the events file and output path');
    json(await encodeOpinions(input!,output!));
    return;
  }
  if (command !== 'inspect' && command !== 'issue' && command !== 'verify' &&
      command !== 'locate' && command !== 'compare' && command !== 'reconcile') {
    fail('usage','unknown command');
  }
  const input = options(command,rest);
  const catalog = await readCatalog(input.sources);

  if (command === 'verify') {
    const packet = await readJson(input.packet!,PACKET_BYTE_LIMIT);
    const selected = selectPacket(packet);
    if (selected.sourcePackSha256 !== catalog.digest) fail('packet-catalog','wrong source pack for this packet');
    const report = await readJournal(input.capture,catalog,{chunkSize:input.chunk,prefix:selected.bytes});
    if (selected.opinion && !input.opinions) fail('packet-opinion','this packet pins an opinion record; supply --opinions');
    let opinions: Reconciliation | null = null;
    if (selected.opinion) {
      const record = await readOpinions(input.opinions!,{chunkSize:input.chunk,prefix:selected.opinion.bytes});
      if (record.record.bytes !== selected.opinion.bytes || record.record.sha256 !== selected.opinion.sha256) {
        fail('packet-opinion','the opinion prefix differs from the issued input');
      }
      opinions = reconcileOpinions(report,record);
    } else if (input.opinions) {
      fail('packet-opinion','this packet was issued without an opinion record');
    }
    const verified = verifyPacket(report,catalog.digest,packet,opinions);
    json({verified:true,revision:verified.revision,packetSha256:verified.packetSha256});
    return;
  }

  const report = await readJournal(input.capture,catalog,{
    chunkSize:input.chunk,allowPartial:command === 'inspect' || command === 'locate' || command === 'compare',
  });
  if (command === 'reconcile') {
    const reconciliation = await loadOpinions(input.packet!,input.chunk,report,true);
    json({...reconciliation,sourcePackSha256:catalog.digest});
    return;
  }
  const opinions = input.opinions ? await loadOpinions(
    input.opinions,input.chunk,report,command !== 'issue') : null;
  if (command === 'inspect') {
    const drafts = report.drafts.map(draft => ({
      ...draft,readiness:assessReadiness(report.case,draft,opinions),
    }));
    json({...report,sourcePackSha256:catalog.digest,drafts,...(opinions ? {opinions} : {})});
    return;
  }
  if (command === 'locate') {
    json(locateClaim(report,input.revision!,input.clause!,opinions));
    return;
  }
  if (command === 'compare') {
    json(compareDrafts(report,input.before!,input.after!,opinions));
    return;
  }
  const packet = makePacket(report,catalog.digest,{revision:input.revision,opinions});
  const payload = JSON.stringify(packet,null,2) + '\n';
  if (Buffer.byteLength(payload) > PACKET_BYTE_LIMIT) fail('packet-size','review packet exceeds its size limit');
  await atomicNewFile(input.packet!,payload);
  json({revision:packet.revision,packetSha256:packet.packetSha256,claims:packet.claims.length});
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof FormatError ? error.code : (error as NodeJS.ErrnoException).code ?? 'error';
  const at = error instanceof FormatError && error.at !== undefined ? {offset:error.at} : {};
  process.stderr.write(JSON.stringify({code,message,...at}) + '\n');
  process.exitCode = code === 'usage' ? 2 : 1;
}
