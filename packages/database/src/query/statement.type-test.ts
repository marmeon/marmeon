import type { Written } from './statement.ts';

export const written: Written = {
  sql: 'select id from things',
  parameters: [],
  // @ts-expect-error a decoder gets any row, so it cannot claim the columns it reads
  decode: (row: { id: number }) => row,
  decoded: new Set(),
  tables: ['things'],
  appText: false,
};
