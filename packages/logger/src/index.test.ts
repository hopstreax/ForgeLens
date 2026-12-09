import { describe, expect, it } from 'vitest';
import { createLogger } from './index.js';

describe('logger', () => {
  it('creates a logger instance with service binding', () => {
    const logger = createLogger({ service: 'test-service', env: 'test' });
    expect(logger.bindings()).toMatchObject({ service: 'test-service' });
  });
});
