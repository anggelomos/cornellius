import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { bootstrapSql, scramVerifier, withUrls } from '../scripts/bootstrap-db.ts';

test('SCRAM verifier matches the RFC 7677 test vector', () => {
  // RFC 7677 section 3: user "user", password "pencil", salt W22ZaJ0SNY7soEsUEjb6gQ==, 4096 iterations
  const v = scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'), 4096);
  const [, keys] = v.split('$').slice(1);
  const serverKey = Buffer.from(keys!.split(':')[1]!, 'base64');
  // ServerSignature from the RFC = HMAC(ServerKey, AuthMessage); checking the server key through it
  const authMessage =
    'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  assert.equal(createHmac('sha256', serverKey).update(authMessage).digest('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  assert.match(v, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
});

test('bootstrap SQL only creates the two roles and the schema, in one transaction', () => {
  const sql = bootstrapSql('V1', 'V2');
  assert.match(sql, /^\s*BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.match(sql, /CREATE ROLE cornellius LOGIN PASSWORD 'V1'/);
  assert.match(sql, /CREATE ROLE cornellius_ro LOGIN PASSWORD 'V2'/);
  assert.doesNotMatch(sql, /public|service_role|authenticator|pgrst/i);
});

test('withUrls replaces only the two connection strings', () => {
  const env = 'PORT=8788\nDATABASE_URL=postgresql://cornellius:<password>@127.0.0.1:5433/postgres\nQUERY_DATABASE_URL=x\nMCP_TOKEN=\n';
  assert.equal(
    withUrls(env, 'a1', 'b2'),
    'PORT=8788\nDATABASE_URL=postgresql://cornellius:a1@127.0.0.1:5433/postgres\nQUERY_DATABASE_URL=postgresql://cornellius_ro:b2@127.0.0.1:5433/postgres\nMCP_TOKEN=\n',
  );
});
