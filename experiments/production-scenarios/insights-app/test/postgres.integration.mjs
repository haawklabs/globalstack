import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { schemaStatements, securityStatements, driftStatements, saveTranscript, beginItem, vectorLiteral } from '../lib/repository.mjs';
import { executeGuarded, withRegion } from '../lib/region-sql.mjs';
import { reserveTokens, settleTokens } from '../lib/ledger.mjs';
import { fixedSql } from '../copilot/text-to-sql.mjs';

// Schema, row-level security, roles and guarded execution against a real pgvector server.
// Run: node test/postgres.integration.mjs   (needs Docker and the pgvector image)
const image = process.env.INSIGHTS_PGVECTOR_IMAGE ?? 'pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';
const name = `gs-insights-it-${randomBytes(3).toString('hex')}`, password = randomBytes(12).toString('hex');
execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_DB=insights', image], { stdio: 'ignore' });
try {
  const port = Number(JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0].NetworkSettings.Ports['5432/tcp'][0].HostPort);
  const pool = (user, pass, max = 3) => new pg.Pool({ host: '127.0.0.1', port, user, password: pass, database: 'insights', max });
  const admin = pool('postgres', password, 1);
  for (let i = 0; ; i++) { try { await admin.query('SELECT 1'); break; } catch (error) { if (i > 60) throw error; await new Promise(done => setTimeout(done, 500)); } }
  await admin.query("CREATE ROLE writer LOGIN PASSWORD 'w'"); await admin.query("CREATE ROLE reader LOGIN PASSWORD 'r'");
  for (const statement of [...schemaStatements, ...securityStatements({ writer: 'writer', reader: 'reader', database: 'insights' })]) await admin.query(statement);
  for (const statement of [...schemaStatements, ...securityStatements({ writer: 'writer', reader: 'reader', database: 'insights' })]) await admin.query(statement);
  const writer = pool('writer', 'w'), reader = pool('reader', 'r', 2);
  const now = new Date('2001-01-01T00:00:00Z');
  const prior = await reserveTokens(writer, { now, windowSeconds: 600, budget: 200000, estimate: 4500 });
  const policy = { now, windowSeconds: 300, budget: 2400, estimate: 2000 };
  const next = await reserveTokens(writer, policy);
  assert.ok(prior.granted && next.granted);
  assert.equal((await reserveTokens(writer, policy)).granted, false);
  await settleTokens(writer, { ...prior, actual: 4451 });
  await settleTokens(writer, { ...next, actual: 1900 });
  const charges = await admin.query('SELECT window_seconds, used, refusals FROM token_ledger WHERE window_start = $1 ORDER BY window_seconds', [now]);
  assert.deepEqual(charges.rows, [{ window_seconds: 300, used: 1900, refusals: 1 }, { window_seconds: 600, used: 4451, refusals: 0 }]);
  const over = await reserveTokens(writer, { ...policy, estimate: 500 });
  assert.ok(over.granted);
  await settleTokens(writer, { ...over, actual: 831 });
  assert.equal((await reserveTokens(writer, { ...policy, estimate: 1 })).granted, false);
  const peak = await admin.query('SELECT peak_admitted, largest_overrun, used FROM token_ledger WHERE window_start = $1 AND window_seconds = 300', [now]);
  assert.deepEqual(peak.rows, [{ peak_admitted: 2400, largest_overrun: 331, used: 2731 }]);
  const vector = Array.from({ length: 768 }, (_, i) => (i % 7) / 7);
  for (const [id, region] of [['call-001', 'north'], ['call-002', 'south'], ['call-003', 'north']]) {
    await beginItem(writer, { transcriptId: id, blobName: `transcripts/${id}.json`, etag: 'e1', correlationId: 'c' });
    await saveTranscript(writer, { transcriptId: id, blobName: `transcripts/${id}.json`, contentSha256: 'a'.repeat(64), textSha256: 'b'.repeat(64), region, product: 'tv', agent: 'agent-n1',
      callDate: '2026-11-01', sentiment: 'neutral', topic: 'billing', churnRisk: 'low', summary: 's', redactedText: 'r', model: 'm', modelApi: 'responses', correlationId: 'c',
      embedding: vectorLiteral(vector), embeddingModel: 'e', dimensions: 768 });
  }
  assert.ok((await reserveTokens(writer, { windowSeconds: 300, budget: 1000, estimate: 600 })).granted);
  assert.ok(!(await reserveTokens(writer, { windowSeconds: 300, budget: 1000, estimate: 600 })).granted);
  const run = (sql, region, rowCap = 200) => executeGuarded(reader, { sql, region, rowCap, statementTimeoutMs: 1000 });
  assert.deepEqual((await run(fixedSql['region-counts'], 'north')).rows, [{ region: 'north', transcripts: 2 }]);
  assert.deepEqual((await run(fixedSql['region-counts'], 'south')).rows, [{ region: 'south', transcripts: 1 }]);
  assert.equal((await run(fixedSql['region-counts'], 'all')).rows.length, 2);
  assert.deepEqual((await run(fixedSql['embedding-shape'], 'north')).rows, [{ region: 'north', dims: 768, embeddings: 2 }]);
  const capped = await run(fixedSql['row-cap'], 'north', 50);
  assert.equal(capped.rowCount, 50); assert.equal(capped.truncated, true); assert.deepEqual(capped.transaction, { readOnly: true, region: 'north' });
  await assert.rejects(run(fixedSql.timeout, 'north'), error => error.code === 'statement-timeout' && error.sqlState === '57014');
  // No region: RLS shows nothing; every pooled connection is clean after use.
  const clients = await Promise.all([reader.connect(), reader.connect()]);
  for (const client of clients) {
    const row = (await client.query("SELECT current_setting('app.region', true) AS region, (SELECT count(*)::int FROM transcripts) AS visible")).rows[0];
    assert.ok(!row.region); assert.equal(row.visible, 0);
  }
  clients.forEach(client => client.release());
  const probe = async readOnly => { const client = await reader.connect(); try { await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN READ WRITE');
    await client.query("INSERT INTO token_ledger (window_start, window_seconds, budget) VALUES ('2000-01-01', 300, 1)"); return null; } catch (error) { return error.code; } finally { await client.query('ROLLBACK'); client.release(); } };
  assert.equal(await probe(false), '42501'); assert.equal(await probe(true), '25006');
  const short = `[${Array(767).fill(0.1).join(',')}]`;
  await assert.rejects(withRegion(reader, 'north', client => client.query('SELECT $1::vector(768)', [short])), error => error.code === '22000');
  await assert.rejects(withRegion(reader, 'north', client => client.query('SELECT embedding <-> $1::vector FROM transcript_embeddings LIMIT 1', [short])), error => error.code === '22000');
  const similar = await withRegion(reader, 'all', client => client.query(`SELECT b.transcript_id, round((a.embedding <=> b.embedding)::numeric, 6)::float AS distance
    FROM transcript_embeddings a JOIN transcript_embeddings b ON true WHERE a.transcript_id = $1 ORDER BY a.embedding <=> b.embedding, b.transcript_id LIMIT 5`, ['call-001']));
  assert.ok(similar.rows.every(row => row.distance === 0));
  for (const statement of driftStatements.drift) await admin.query(statement);
  await assert.rejects(saveTranscript(writer, { transcriptId: 'call-009', blobName: 'x', contentSha256: 'a'.repeat(64), textSha256: 'c'.repeat(64), region: 'north', product: 'tv', agent: 'a',
    callDate: '2026-11-01', sentiment: 'neutral', topic: 'billing', churnRisk: 'low', summary: 's', redactedText: 'r', model: 'm', modelApi: 'responses', correlationId: 'c',
    embedding: vectorLiteral(vector), embeddingModel: 'e', dimensions: 768 }), error => error.code === '42703');
  for (const statement of driftStatements.repair) await admin.query(statement);
  await writer.query('DELETE FROM transcripts WHERE transcript_id = $1', ['call-003']);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM transcript_embeddings WHERE transcript_id = 'call-003'")).rows[0].n, 0);
  await Promise.all([admin.end(), writer.end(), reader.end()]);
  console.log('postgres integration: ok');
} finally { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); }
