export declare const ROW: string;
export declare const PASSWORD: string;
export declare const PARTNER: string;
export declare const OWN: string;

/** An error shaped like a Postgres server error with a cause, its secrets the values above. */
export declare function crashError(): Error;
