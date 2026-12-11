#!/usr/bin/env node
import { relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { check, drop, exportSql, generate, migrate, pull, push, readJournal, studio, up, type FirebirdColumnRename, type FirebirdRenameResolver } from './index.js';

const HELP = `drizzle-firebird: migrations and introspection for drizzle-firebird

Usage: drizzle-firebird <command> [options]

Commands:
  generate   write a migration for what changed in the schema since the last one
  pull       write the database's tables as a drizzle-firebird schema module
  migrate    apply the migrations that have not run yet
  push       change the database to match the schema directly, without migration files
  check      check the migrations folder, and that the schema has no ungenerated changes
  export     print the whole schema as SQL
  drop       remove the latest migration (its SQL, snapshot and journal entry)
  up         rewrite the snapshots of older drizzle-firebird versions in the current format
  studio     a web UI on 127.0.0.1 to browse and edit the database and run SQL

Options:
  --config <file>          config file (default: drizzle-firebird.config.ts / .js in the current folder)
  --name <name>            generate: name of the migration (0001_<name>.sql)
  --custom                 generate: an empty migration to write by hand
  --rename <t.old=new>     generate, push: column old of table t was renamed to new (repeatable)
  --out <file>             pull: file to write (default: the config's schema file)
  --force                  push, drop: run without asking
  --strict                 push: ask before running any statement (the default; config strict: false
                           asks only when a table, column or sequence is dropped)
  --verbose                push: print the statements (the default; config verbose: false prints the count)
  --port <n>               studio: port (default 4983)
  --host <host>            studio: address to listen on (default 127.0.0.1)
  -h, --help

When columns of a table were dropped and others added, generate and push ask
whether any of them are renames (on a terminal; elsewhere, pass --rename).

pull and push manage only the tables, views and sequences that the config's
tablesFilter and schemaFilter select; push leaves the others alone.
`;

const statements = (n: number) => `${n} statement${n === 1 ? '' : 's'}`;
const rel = (path: string) => relative(process.cwd(), path) || path;
const interactive = process.stdin.isTTY && process.stdout.isTTY;

async function ask(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(question)).trim();
	} finally {
		rl.close();
	}
}

function parseRename(value: string): FirebirdColumnRename {
	const m = /^(.+)\.([^.=]+)=(.+)$/.exec(value);
	if (!m) throw new Error(`--rename ${value}: expected table.old=new (or schema.table.old=new)`);
	return { table: m[1]!, from: m[2]!, to: m[3]! };
}

/** Ask, per added column, whether it is one of the dropped ones renamed. */
const askRenames: FirebirdRenameResolver = async (candidates) => {
	const renames: FirebirdColumnRename[] = [];
	for (const { table, removed, added } of candidates) {
		const left = [...removed];
		for (const column of added) {
			if (!left.length) break;
			const options = left.map((r, i) => `  ${i + 1}) renamed from ${r}`).join('\n');
			const answer = await ask(`${table}.${column} is new. Is it\n  0) a new column\n${options}\n? [0] `);
			const pick = Number(answer || 0);
			if (pick >= 1 && pick <= left.length) renames.push({ table, from: left.splice(pick - 1, 1)[0]!, to: column });
		}
	}
	return renames;
};

async function main(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			config: { type: 'string' },
			name: { type: 'string' },
			custom: { type: 'boolean' },
			out: { type: 'string' },
			rename: { type: 'string', multiple: true },
			force: { type: 'boolean' },
			strict: { type: 'boolean' },
			verbose: { type: 'boolean' },
			port: { type: 'string' },
			host: { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	const command = positionals[0];
	if (values.help || !command) {
		process.stdout.write(HELP);
		return command || values.help ? 0 : 1;
	}
	const { config, base, file } = await loadConfig(values.config);
	// export writes SQL to stdout: keep it clean
	(command === 'export' ? console.error : console.log)(`Config: ${rel(file)}`);
	const renames = { renames: (values.rename ?? []).map(parseRename), resolveRenames: interactive ? askRenames : undefined };

	switch (command) {
		case 'generate': {
			const result = await generate(config, { base, name: values.name, custom: values.custom, ...renames });
			for (const w of result.warnings) console.warn(`warning: ${w}`);
			if (!result.file) console.log('No schema changes, nothing to generate.');
			else console.log(`Wrote ${rel(result.file)}${result.statements.length ? ` (${statements(result.statements.length)})` : ''}`);
			return 0;
		}
		case 'pull': {
			const result = await pull(config, { base, file: values.out });
			for (const w of result.warnings) console.warn(`warning: ${w}`);
			const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
			const { tables, views = {}, sequences = {}, domains = {}, triggers = {}, procedures = {}, functions = {}, packages = {} } = result.snapshot;
			const counts = [
				count(Object.keys(tables).length, 'table'),
				count(Object.keys(views).length, 'view'),
				count(Object.keys(sequences).length, 'sequence'),
				...(Object.keys(domains).length ? [count(Object.keys(domains).length, 'domain')] : []),
				...(Object.keys(triggers).length ? [count(Object.keys(triggers).length, 'trigger')] : []),
				...(Object.keys(procedures).length ? [count(Object.keys(procedures).length, 'procedure')] : []),
				...(Object.keys(functions).length ? [count(Object.keys(functions).length, 'function')] : []),
				...(Object.keys(packages).length ? [count(Object.keys(packages).length, 'package')] : []),
			];
			console.log(`Wrote ${rel(result.file)} (${counts.join(', ')})`);
			return 0;
		}
		case 'migrate': {
			const applied = await migrate(config, { base });
			console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Nothing to apply.');
			return 0;
		}
		case 'push': {
			const result = await push(config, {
				base,
				...renames,
				confirm: async (list, warnings, { dataLoss }) => {
					const verbose = values.verbose || (config.verbose ?? true);
					const strict = values.strict || (config.strict ?? true);
					if (verbose) console.log(`\n${list.join('\n\n')}\n`);
					else console.log(`${statements(list.length)} to run${dataLoss.length ? `, of which these lose data:\n\n${dataLoss.join('\n')}\n` : '.'}`);
					for (const w of warnings) console.warn(`warning: ${w}`);
					if (values.force || (!strict && !dataLoss.length)) return true;
					if (!interactive) throw new Error('push changes the database: run it on a terminal to confirm, or pass --force');
					const loss = dataLoss.length ? (list.length === 1 ? ' It loses data.' : ` ${dataLoss.length} of them lose data.`) : '';
					return /^y(es)?$/i.test(await ask(`Run ${list.length === 1 ? 'this statement' : `these ${list.length} statements`}?${loss} [y/N] `));
				},
			});
			if (!result.statements.length) console.log('The database matches the schema.');
			else console.log(result.applied ? `Done: ${statements(result.statements.length)}.` : 'Nothing was run.');
			return 0;
		}
		case 'check': {
			const result = await check(config, { base });
			for (const p of result.problems) console.error(`problem: ${p}`);
			if (result.pending.length) {
				console.error(`The schema has changes no migration holds yet (${result.pending.length} statements): run drizzle-firebird generate.`);
			}
			if (result.problems.length || result.pending.length) return 1;
			console.log('Migrations are consistent and up to date with the schema.');
			return 0;
		}
		case 'export': {
			const result = await exportSql(config, { base });
			for (const w of result.warnings) console.warn(`warning: ${w}`);
			if (result.statements.length) process.stdout.write(`${result.statements.join('\n\n')}\n`);
			return 0;
		}
		case 'drop': {
			const last = readJournal(resolve(base, config.out ?? './drizzle')).entries.at(-1);
			if (!last) {
				console.log('There are no migrations.');
				return 0;
			}
			if (!values.force) {
				if (!interactive) throw new Error('drop deletes migration files: run it on a terminal to confirm, or pass --force');
				if (!/^y(es)?$/i.test(await ask(`Remove ${last.tag}? It stays applied to databases it ran on. [y/N] `))) {
					console.log('Nothing was removed.');
					return 0;
				}
			}
			const result = drop(config, { base });
			console.log(result.tag ? `Removed ${result.tag} (${result.files.map(rel).join(', ')})` : 'There are no migrations.');
			return 0;
		}
		case 'studio': {
			const running = await studio(config, { port: values.port === undefined ? undefined : Number(values.port), host: values.host });
			console.log(`drizzle-firebird studio is running: ${running.url}\n(the link holds this run's access token; Ctrl+C stops it)`);
			await new Promise<void>((resolve) => {
				const stop = () => resolve();
				process.once('SIGINT', stop);
				process.once('SIGTERM', stop);
			});
			await running.close();
			return 0;
		}
		case 'up': {
			const result = up(config, { base });
			console.log(result.upgraded.length ? `Upgraded ${result.upgraded.map(rel).join(', ')}` : 'The snapshots are current.');
			return 0;
		}
		default:
			console.error(`Unknown command ${command}\n`);
			process.stderr.write(HELP);
			return 1;
	}
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error: Error) => {
		console.error(`error: ${error.message}`);
		process.exit(1);
	},
);
