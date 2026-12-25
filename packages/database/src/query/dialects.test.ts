import { describe, expect, it } from 'vitest';
import { sqliteAffinity } from './dialects.ts';

describe('the affinity SQLite gives a declared type', () => {
  it.each([
    ['tinyint', 'numeric'],
    ['mediumint', 'numeric'],
    ['int8', 'numeric'],
    ['BIGINT', 'numeric'],
    ['numeric', 'numeric'],
    ['decimal(10,2)', 'numeric'],
    ['boolean', 'numeric'],
    ['datetime', 'numeric'],
    ['date', 'numeric'],
    ['real', 'numeric'],
    ['double precision', 'numeric'],
    // INT comes before every other word.
    ['floating point', 'numeric'],
    ['uuid', 'numeric'],
    ['varchar(36)', 'text'],
    ['CHARACTER(20)', 'text'],
    ['text', 'text'],
    ['clob', 'text'],
    ['blob', 'none'],
    ['', 'none'],
  ])('takes %j as %s', (type, affinity) => {
    expect(sqliteAffinity(type)).toBe(affinity);
  });
});
