import { createSocket, type Socket } from 'node:dgram';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTxtResolver } from '../../../src/lib/dns-txt.js';

// A tiny UDP DNS server: TXT answers from a map, NXDOMAIN for unknown names, SERVFAIL for
// `fail.test` and no answer at all for `slow.test`.
const RECORDS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'one.test': [['relay-domain-verification=abc']],
  'split.test': [['relay-domain-', 'verification=', 'xyz'], ['v=spf1 -all']],
  'empty.test': [],
};

function qname(msg: Buffer): { name: string; end: number } {
  const labels: string[] = [];
  let at = 12;
  for (let len = msg.readUInt8(at); len !== 0; len = msg.readUInt8(at)) {
    labels.push(msg.toString('latin1', at + 1, at + 1 + len));
    at += len + 1;
  }
  return { name: labels.join('.').toLowerCase(), end: at + 5 };
}

function answer(query: Buffer): Buffer | null {
  const { name, end } = qname(query);
  if (name === 'slow.test') return null;
  const records = RECORDS[name];
  const rcode = name === 'fail.test' ? 2 : records === undefined ? 3 : 0;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8180 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records?.length ?? 0, 6);
  const rrs = (records ?? []).map((chunks) => {
    const rdata = Buffer.concat(
      chunks.map((c) => Buffer.concat([Buffer.from([c.length]), Buffer.from(c, 'latin1')])),
    );
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0);
    rr.writeUInt16BE(16, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(60, 6);
    rr.writeUInt16BE(rdata.length, 10);
    return Buffer.concat([rr, rdata]);
  });
  return Buffer.concat([header, query.subarray(12, end), ...rrs]);
}

let server: Socket;
// Binds but never answers: a second distinct server, so c-ares would try it after the first.
let silent: Socket;
let servers: string[];

beforeAll(async () => {
  server = createSocket('udp4');
  server.on('message', (msg, from) => {
    const reply = answer(msg);
    if (reply !== null) server.send(reply, from.port, from.address);
  });
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  servers = [`127.0.0.1:${String(server.address().port)}`];
  silent = createSocket('udp4');
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
});

afterAll(() => {
  server.close();
  silent.close();
});

describe('TXT lookups for domain proof', () => {
  it('REQ-736: joins the strings of a long record and returns every record', async () => {
    const dns = createTxtResolver({ timeoutMs: 1_000, servers });
    expect(await dns.txt('one.test')).toEqual(['relay-domain-verification=abc']);
    expect(await dns.txt('split.test')).toEqual(['relay-domain-verification=xyz', 'v=spf1 -all']);
  });

  it('REQ-736: no such name or no TXT there is an empty answer', async () => {
    const dns = createTxtResolver({ timeoutMs: 1_000, servers });
    expect(await dns.txt('missing.test')).toEqual([]);
    expect(await dns.txt('empty.test')).toEqual([]);
  });

  it('REQ-736: a server failure or silence is unreadable, within the timeout overall', async () => {
    expect(await createTxtResolver({ timeoutMs: 300, servers }).txt('fail.test')).toBe(
      'unreadable',
    );
    // Two silent servers at 300 ms a try would take 600 ms or more without the overall bound.
    const dns = createTxtResolver({
      timeoutMs: 300,
      servers: [...servers, `127.0.0.1:${String(silent.address().port)}`],
    });
    const started = Date.now();
    expect(await dns.txt('slow.test')).toBe('unreadable');
    expect(Date.now() - started).toBeLessThan(500);
  });
});
