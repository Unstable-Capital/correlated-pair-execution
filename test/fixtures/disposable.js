import { randomBytes, randomUUID } from 'node:crypto';

// A non-signing, disposable recipient for quote and encoding tests.
export function createFixtureAddress() {
  return `0x${randomBytes(20).toString('hex')}`;
}

// Only used to exercise URL and queue-name parsing with mock providers.
export function createFixtureToken() {
  return `test-${randomUUID()}`;
}
