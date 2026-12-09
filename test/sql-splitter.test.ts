import { describe, expect, it } from 'vitest';
import { splitStatements } from '../src/sql-splitter.js';

describe('splitStatements', () => {
	it('splits on ; and ignores blank and comment-only pieces', () => {
		expect(splitStatements(`
			-- users
			create table users (id integer primary key);
			/* index */ create index users_id on users (id);
			;
			-- trailing comment
		`)).toEqual(['-- users\n\t\t\tcreate table users (id integer primary key)', '/* index */ create index users_id on users (id)']);
	});

	it('ignores terminators inside literals, quoted identifiers, Q-strings and comments', () => {
		expect(splitStatements(`
			insert into t (s) values ('a;b''c;');
			create table "odd;name" (x integer);
			insert into t (s) values (q'{x;y}');
			select 1 from rdb$database; -- done; really
			/* ; */ select 2 from rdb$database
		`)).toEqual([
			"insert into t (s) values ('a;b''c;')",
			'create table "odd;name" (x integer)',
			"insert into t (s) values (q'{x;y}')",
			'select 1 from rdb$database',
			'-- done; really\n\t\t\t/* ; */ select 2 from rdb$database',
		]);
	});

	it('follows SET TERM for PSQL bodies', () => {
		const statements = splitStatements(`
			create table t (id integer, v integer);
			SET TERM ^ ;
			create trigger t_bi for t before insert as
			begin
			  new.v = 1;
			  if (new.id is null) then new.id = 0;
			end^
			create procedure p returns (x integer) as begin x = 1; suspend; end^
			SET TERM ; ^
			insert into t (id) values (1);
		`);
		expect(statements).toHaveLength(4);
		expect(statements[1]).toMatch(/^create trigger t_bi[\s\S]*new\.id = 0;\n\s*end$/);
		expect(statements[2]).toBe('create procedure p returns (x integer) as begin x = 1; suspend; end');
		expect(statements[3]).toBe('insert into t (id) values (1)');
	});

	it('drops isql-only commands but keeps DSQL SET statements', () => {
		expect(splitStatements(`
			SET SQL DIALECT 3;
			SET NAMES UTF8;
			create sequence s;
			SET GENERATOR s TO 10;
			SET STATISTICS INDEX rdb$index_0;
			COMMIT WORK;
			commit;
		`)).toEqual(['create sequence s', 'SET GENERATOR s TO 10', 'SET STATISTICS INDEX rdb$index_0']);
	});

	it('uses drizzle-kit statement breakpoints when present', () => {
		expect(splitStatements('create table a (x integer);\n--> statement-breakpoint\ncreate table b (y integer);\n')).toEqual([
			'create table a (x integer)',
			'create table b (y integer)',
		]);
	});
});
