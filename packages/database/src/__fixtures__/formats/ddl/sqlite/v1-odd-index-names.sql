create table "ddl_odd_index_names" ("id" integer primary key autoincrement, "meta.rank" integer not null, "rank" integer not null, "rank asc" integer not null);
create index "ddl_odd_index_names_plain" on "ddl_odd_index_names" ("rank", "rank asc");
create unique index "ddl_odd_index_names_unique" on "ddl_odd_index_names" ("rank asc", "meta.rank");
