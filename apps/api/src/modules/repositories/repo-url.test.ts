import { describe, expect, it } from 'vitest';
import { parseAndNormalizeRepositoryUrl, RepositoryUrlValidationError } from './repo-url.js';

describe('parseAndNormalizeRepositoryUrl', () => {
  it('accepts and normalizes valid HTTPS GitHub repository URLs', () => {
    expect(parseAndNormalizeRepositoryUrl('https://github.com/ForgeLens/Core')).toEqual({
      canonicalUrl: 'https://github.com/forgelens/core',
      provider: 'GITHUB',
      owner: 'forgelens',
      name: 'core',
    });
  });

  it('normalizes .git suffix and trailing slash into the same canonical URL', () => {
    const expected = {
      canonicalUrl: 'https://github.com/forgelens/core',
      provider: 'GITHUB',
      owner: 'forgelens',
      name: 'core',
    };

    expect(parseAndNormalizeRepositoryUrl('https://github.com/forgelens/core.git')).toEqual(
      expected,
    );
    expect(parseAndNormalizeRepositoryUrl('https://github.com/forgelens/core/')).toEqual(expected);
    expect(parseAndNormalizeRepositoryUrl('https://github.com/ForgeLens/Core.git/')).toEqual(
      expected,
    );
  });

  it('rejects non-HTTPS protocols including HTTP, SSH, git, and file', () => {
    for (const url of [
      'http://github.com/forgelens/core',
      'ssh://git@github.com/forgelens/core.git',
      'git://github.com/forgelens/core.git',
      'file:///etc/passwd',
      'ftp://github.com/forgelens/core',
    ]) {
      expect(() => parseAndNormalizeRepositoryUrl(url)).toThrow(RepositoryUrlValidationError);
    }
  });

  it('rejects embedded credentials and custom ports', () => {
    expect(() =>
      parseAndNormalizeRepositoryUrl('https://user:token@github.com/forgelens/core'),
    ).toThrow('Repository URL must not contain embedded credentials');
    expect(() => parseAndNormalizeRepositoryUrl('https://github.com:8443/forgelens/core')).toThrow(
      'Repository URL must not specify a custom port',
    );
  });

  it('rejects query strings and fragments', () => {
    for (const url of [
      'https://github.com/forgelens/core?tab=readme',
      'https://github.com/forgelens/core#readme',
      'https://github.com/forgelens/core?',
      'https://github.com/forgelens/core#',
    ]) {
      expect(() => parseAndNormalizeRepositoryUrl(url)).toThrow(
        'Repository URL must not contain query parameters or fragments',
      );
    }
  });

  it('rejects unsupported hostnames including SSRF targets', () => {
    for (const url of [
      'https://127.0.0.1/forgelens/core',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/forgelens/core',
      'https://gitlab.com/forgelens/core',
      'https://www.github.com/forgelens/core',
    ]) {
      expect(() => parseAndNormalizeRepositoryUrl(url)).toThrow(RepositoryUrlValidationError);
    }
  });

  it('rejects malformed or unsupported repository paths', () => {
    for (const url of [
      'https://github.com/',
      'https://github.com/forgelens',
      'https://github.com/forgelens/core/tree/main',
      'https://github.com/forgelens//core',
      'https://github.com/forgelens/.git',
      'https://github.com/forgelens/.',
      'https://github.com/forgelens/..',
      'not-a-url',
    ]) {
      expect(() => parseAndNormalizeRepositoryUrl(url)).toThrow(RepositoryUrlValidationError);
    }
  });

  it('rejects provider/hostname mismatches', () => {
    expect(() =>
      parseAndNormalizeRepositoryUrl('https://github.com/forgelens/core', 'GITLAB'),
    ).toThrow('Provider GITLAB does not match host github.com');
  });
});
