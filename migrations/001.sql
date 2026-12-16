-- Applied by migrate() under an advisory transaction lock.
create table if not exists migrations(version int primary key);
-- Run once on a dedicated database
create table users(id uuid primary key default gen_random_uuid(), name text not null);
create table tenants(id uuid primary key default gen_random_uuid(),owner_id uuid references users not null,name text not null, quota int not null default 250 check(quota>0),capacity int not null default 20000 check(capacity>0));
create table api_keys(hash text primary key,tenant uuid references tenants not null unique);
create table endpoints(id uuid primary key default gen_random_uuid(),tenant uuid references tenants not null,url text not null,secret text not null,types text[] not null,active boolean not null default true, max_attempts int not null check(max_attempts between 1 and 20),unique(tenant,id));
create table events(id uuid primary key default gen_random_uuid(),tenant uuid references tenants not null,ikey text not null,fingerprint text not null,kind text not null,payload jsonb not null,created timestamptz not null default now(),routed timestamptz,unique(tenant,ikey),unique(tenant,id));
create table deliveries(id uuid primary key default gen_random_uuid(),tenant uuid not null,event uuid not null,endpoint uuid not null,
 foreign key(tenant,event) references events(tenant,id), foreign key(tenant,endpoint) references endpoints(tenant,id),unique(event,endpoint),
 state text not null default 'PENDING' check(state in ('PENDING','PROCESSING','SUCCEEDED','RETRY_WAIT','DEAD','CANCELLED')),
 tries int not null default 0,cycle int not null default 0,started timestamptz not null default now(),due timestamptz not null default now(),token uuid,lease timestamptz,finished timestamptz,
 check((state='PROCESSING')=(token is not null)),check((token is null)=(lease is null)));
create table attempts(token uuid primary key,delivery uuid references deliveries not null,cycle int not null,n int not null,started timestamptz default now(),finished timestamptz,result text,status int,unique(delivery,cycle,n));
create table outbox(id uuid primary key,event uuid unique references events,delivery uuid unique references deliveries,available timestamptz not null default now(),owner uuid,expires timestamptz,published int not null default 0,check(num_nonnulls(event,delivery)=1),check(id=coalesce(event,delivery)));
create table dead_letters(delivery uuid references deliveries,cycle int,reason text not null,created timestamptz default now(),primary key(delivery,cycle));
create table replays(tenant uuid references tenants,ikey text, fingerprint text not null,ids uuid[] not null,primary key(tenant,ikey));
create table audit(tenant uuid references tenants,action text not null,created timestamptz default now(),details jsonb);
create index dispatch on outbox(available,id);
create index pending_events on events(tenant) where routed is null;
create index history on events(tenant,created desc);
create index delivery_history on deliveries(tenant,started desc);
create index inflight on deliveries(endpoint,lease) where state='PROCESSING';
create index outstanding on deliveries(tenant,due) where finished is null;
insert into migrations values(1);
create index endpoint_history on deliveries(endpoint,started desc);
