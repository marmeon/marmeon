create table `ddl_entries` (`id` bigint primary key auto_increment, `form_id` integer not null, `title` varchar(255) not null, `created_at` datetime(3) not null) default character set utf8mb4 collate utf8mb4_0900_bin;
create index `ddl_entries_form_id_created_at_id_index` on `ddl_entries` (`form_id`, `created_at` desc, `id` desc);
create unique index `ddl_entries_title_desc` on `ddl_entries` (`form_id`, `title` desc);
alter table `ddl_entries` rename column `title` to `heading`;
create index `ddl_entries_mixed` on `ddl_entries` (`form_id` desc, `heading`);
create table `ddl_odd_names` (`id` bigint primary key auto_increment, `meta.rank` integer not null, `rank` integer not null, `rank asc` integer not null) default character set utf8mb4 collate utf8mb4_0900_bin;
create index `ddl_odd_names_listing` on `ddl_odd_names` (`meta.rank` desc, `rank asc` desc);
