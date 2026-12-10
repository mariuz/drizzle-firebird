#!/usr/bin/env node
import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { generate, migrate, pull } from './index.js';

const HELP = `drizzle-firebird: migrations and introspection for drizzle-firebird

Usage: drizzle-firebird <command> [options]

Commands:
  generate   write a migration for what changed in the schema since the last one
  pull       write the database's tables as a drizzle-firebird schema module
  migrate    apply the migrations that have not run yet

Options:
  --config <file>   config file (default: drizzle-firebird.config.ts / .js in the current folder)
  --name <name>     generate: name of the migration (0001_<name>.sql)
  --custom          generate: an empty migration to write by hand
  --out <file>      pull: file to write (default: the config's schema file)
  -h, --help
`;

const rel = (path: string) => relative(process.cwd(), path) || path;

async function main(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			config: { type: 'string' },
			name: { type: 'string' },
			custom: { type: 'boolean' },
			out: { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	const command = positionals[0];
	if (values.help || !command) {
		process.stdout.write(HELP);
		return command || values.help ? 0 : 1;
	}
	const { config, base, file } = await loadConfig(values.config);
	console.log(`Config: ${rel(file)}`);

	switch (command) {
		case 'generate': {
			const result = await generate(config, { base, name: values.name, custom: values.custom });
			for (const w of result.warnings) console.warn(`warning: ${w}`);
			if (!result.file) console.log('No schema changes, nothing to generate.');
			else console.log(`Wrote ${rel(result.file)}${result.statements.length ? ` (${result.statements.length} statements)` : ''}`);
			return 0;
		}
		case 'pull': {
			const result = await pull(config, { base, file: values.out });
			for (const w of result.warnings) console.warn(`warning: ${w}`);
			console.log(`Wrote ${rel(result.file)} (${Object.keys(result.snapshot.tables).length} tables)`);
			return 0;
		}
		case 'migrate': {
			const applied = await migrate(config, { base });
			console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Nothing to apply.');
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
