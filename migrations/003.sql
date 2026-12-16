alter table api_keys add column expires_at timestamptz;
insert into migrations values(3);
