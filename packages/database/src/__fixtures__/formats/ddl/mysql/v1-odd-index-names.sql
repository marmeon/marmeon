create table `ddl_odd_index_names` (`id` bigint primary key auto_increment, `meta.rank` integer not null, `rank` integer not null, `rank asc` integer not null) default character set utf8mb4 collate utf8mb4_0900_bin;
create index `ddl_odd_index_names_plain` on `ddl_odd_index_names` (`rank`, `rank asc`);
create unique index `ddl_odd_index_names_unique` on `ddl_odd_index_names` (`rank asc`, `meta.rank`);
