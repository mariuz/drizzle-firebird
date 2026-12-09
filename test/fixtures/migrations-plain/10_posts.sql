create table posts (id integer primary key, user_id integer not null references users (id), title varchar(100));
create index posts_user on posts (user_id);
