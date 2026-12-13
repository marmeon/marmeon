create table "ddl_drafts" ("id" integer primary key autoincrement, "form_id" integer not null, "stage" varchar(255) not null, "rank" integer not null);
create unique index "ddl_drafts_live_rank" on "ddl_drafts" ("form_id", "rank" desc) where "stage" = 'live';
