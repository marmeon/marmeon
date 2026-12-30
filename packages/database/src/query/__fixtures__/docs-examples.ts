// What the examples of docs/query-builder.md stand on. Texts, not modules of this package: they augment `Tables` of an app.

/** As `marmeon db:types` would write it for the tables the page speaks of. */
export const TYPES = `import type { Decimal, Generated, Secret, Timestamp } from '@marmeon/database';

declare module '@marmeon/database' {
  interface Tables {
    /**
     * Owned by \`notes\`.
     * Primary key: id.
     * Unique: user_id.
     * Foreign key: user_id -> users.id (on delete cascade).
     */
    activity: {
      id: Generated<number>;
      user_id: number;
      visits: number;
      last_seen_at: Timestamp;
    };
    /**
     * Owned by \`notes\`.
     * Timestamps.
     * Primary key: id.
     * Foreign key: user_id -> users.id (on delete cascade).
     */
    drafts: {
      id: Generated<number>;
      user_id: number;
      title: string;
      created_at: Generated<Timestamp>;
      updated_at: Generated<Timestamp>;
    };
    /**
     * Owned by \`notes\`.
     * Soft deletes.
     * Primary key: id.
     * Foreign key: parent_id -> folders.id (on delete cascade).
     */
    folders: {
      id: Generated<number>;
      parent_id: number | null;
      name: string;
      deleted_at: Timestamp | null;
    };
    /**
     * Owned by \`notes\`.
     * Soft deletes, timestamps.
     * Primary key: id.
     * Foreign key: user_id -> users.id (on delete cascade).
     */
    notes: {
      id: Generated<number>;
      user_id: number;
      team_id: Generated<number>;
      title: string;
      body: string | null;
      pinned: Generated<boolean>;
      views: Generated<number>;
      views_before: number | null;
      archived_at: Timestamp | null;
      deleted_at: Timestamp | null;
      created_at: Generated<Timestamp>;
      updated_at: Generated<Timestamp>;
    };
    /**
     * Owned by \`auth\`.
     * Primary key: id.
     * Unique: token_hash.
     * Foreign key: user_id -> users.id (on delete cascade).
     */
    personal_access_tokens: {
      id: Generated<number>;
      user_id: number;
      token_hash: Secret<string>;
    };
    /**
     * Owned by \`auth\`.
     * Primary key: id.
     * Foreign key: user_id -> users.id (on delete cascade).
     */
    profile_links: {
      id: Generated<number>;
      user_id: number;
      url: string;
    };
    /**
     * Owned by \`notes\`.
     * Primary key: id.
     */
    sales: {
      id: Generated<number>;
      total: Decimal;
    };
    /**
     * Owned by \`notes\`.
     * Primary key: id.
     */
    seats: {
      id: Generated<number>;
      free: number;
    };
    /**
     * Owned by \`auth\`, exposed to the other modules.
     * Soft deletes.
     * Primary key: id.
     * Unique: email.
     */
    users: {
      id: Generated<number>;
      name: string;
      email: string;
      password: Secret<string | null>;
      deleted_at: Timestamp | null;
    };
  }
  interface Relations {
    activity: {
      user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: true };
    };
    drafts: {
      user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: true };
    };
    folders: {
      folders: { kind: 'hasMany'; table: 'folders'; foreignKey: 'parent_id'; localKey: 'id'; targetKey: 'parent_id' };
      parent: { kind: 'belongsTo'; table: 'folders'; foreignKey: 'parent_id'; localKey: 'parent_id'; targetKey: 'id'; nullable: true };
    };
    notes: {
      user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: true };
    };
    personal_access_tokens: {
      user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: true };
    };
    profile_links: {
      user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: true };
    };
    users: {
      activity: { kind: 'hasOne'; table: 'activity'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id'; nullable: true };
      drafts: { kind: 'hasMany'; table: 'drafts'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' };
      notes: { kind: 'hasMany'; table: 'notes'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' };
      personal_access_tokens: { kind: 'hasMany'; table: 'personal_access_tokens'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' };
      profile_links: { kind: 'hasMany'; table: 'profile_links'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' };
    };
  }
  interface PrimaryKeys {
    activity: 'id';
    drafts: 'id';
    folders: 'id';
    notes: 'id';
    personal_access_tokens: 'id';
    profile_links: 'id';
    sales: 'id';
    seats: 'id';
    users: 'id';
  }
  interface TableOwners {
    activity: 'notes';
    drafts: 'notes';
    folders: 'notes';
    notes: 'notes';
    personal_access_tokens: 'auth';
    profile_links: 'auth';
    sales: 'notes';
    seats: 'notes';
    users: 'auth';
  }
  interface ExposedTables {
    users: true;
  }
  interface Modules {
    auth: true;
    notes: true;
  }
}
`;

/** The names a fragment uses without declaring them. */
export const AMBIENT = `// The names the fragments of the page use without declaring them.
import type { Connections, CursorEncrypter, Database } from '@marmeon/database/query';

export declare let db: Database;
export declare let userId: number;
export declare let id: number;
export declare let term: string | undefined;
export declare let word: string;
export declare let pinnedOnly: boolean;
export declare let lastYear: Date;
export declare let folderId: number;
export declare let hash: string;
export declare let password: string;
export declare const hasher: { hash(value: string): Promise<string> };
export declare let ctx: { query: Record<string, string | undefined> };
export declare let encrypter: CursorEncrypter;
export declare let connections: Connections;
export declare const archive: { add(value: unknown): Promise<void> };
export declare const currentTeam: () => number;
`;
