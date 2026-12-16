alter table endpoints add column retry jsonb;
insert into migrations values(2);
