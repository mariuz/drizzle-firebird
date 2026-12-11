import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Casing } from 'drizzle-orm/utils';
import type { FirebirdIdentifierCase } from '../dialect.js';
import type { FirebirdObjectFilter } from './filter.js';

export interface FirebirdKitConfig extends FirebirdObjectFilter {
	/** Schema module(s): files, or folders whose .ts / .js files are all read. */
	schema: string | string[];
	/** Migrations folder. Default `./drizzle`. */
	out?: string;
	/** For `pull` and `migrate`: node-firebird connection options, or a firebird:// URI. */
	dbCredentials?: Record<string, unknown> | string;
	/** As in drizzle(). Default `'upper'`. */
	identifierCase?: FirebirdIdentifierCase;
	/** As in drizzle(): column keys to names. */
	casing?: Casing;
	/** As in migrate(). Default `__drizzle_migrations`. */
	migrationsTable?: string;
	/**
	 * push: ask before running any statement. Default `true`; with `false`,
	 * push asks only when a statement drops a table, column or sequence.
	 */
	strict?: boolean;
	/** push: print the statements before running them. Default `true`; with `false`, only their count. */
	verbose?: boolean;
}

/** Type-checks a `drizzle-firebird.config.ts`. */
export function defineConfig(config: FirebirdKitConfig): FirebirdKitConfig {
	return config;
}

export const CONFIG_FILES = ['drizzle-firebird.config.ts', 'drizzle-firebird.config.mts', 'drizzle-firebird.config.js', 'drizzle-firebird.config.mjs'];

const SOURCE = /\.(?:[cm]?ts|[cm]?js)$/;
const TYPESCRIPT = /\.[cm]?ts$/;

/** The schema files a config names: files as given, folders expanded to their source files. */
export function schemaFiles(schema: string | string[], base: string): string[] {
	const files: string[] = [];
	for (const entry of Array.isArray(schema) ? schema : [schema]) {
		const path = resolve(base, entry);
		if (!existsSync(path)) throw new Error(`drizzle-firebird kit: schema ${entry} not found`);
		if (statSync(path).isDirectory()) {
			for (const name of readdirSync(path).sort()) {
				if (SOURCE.test(name) && !name.endsWith('.d.ts') && !/\.(test|spec)\./.test(name)) files.push(join(path, name));
			}
		} else files.push(path);
	}
	return files;
}

let counter = 0;

/**
 * Import modules (TypeScript too) as one program, so tables shared between
 * schema files stay the same objects. TypeScript is bundled with esbuild when
 * it is installed, packages left external; without it, Node's own type
 * stripping (Node 22.18+) is tried.
 */
export async function importModules(files: string[]): Promise<Array<Record<string, unknown>>> {
	if (!files.some((f) => TYPESCRIPT.test(f))) {
		return Promise.all(files.map((f) => import(pathToFileURL(f).href) as Promise<Record<string, unknown>>));
	}
	let esbuild: typeof import('esbuild') | undefined;
	try {
		esbuild = await import('esbuild');
	} catch {
		esbuild = undefined;
	}
	if (!esbuild) {
		try {
			return await Promise.all(files.map((f) => import(pathToFileURL(f).href) as Promise<Record<string, unknown>>));
		} catch (error) {
			throw new Error(
				`drizzle-firebird kit: could not load ${files.map((f) => relative(process.cwd(), f)).join(', ')} (${(error as Error).message}). ` +
					'Install esbuild (npm i -D esbuild) to load TypeScript schema files.',
				{ cause: error },
			);
		}
	}
	const dir = dirname(files[0]!);
	const out = join(dir, `.drizzle-firebird-${process.pid}-${++counter}.mjs`);
	const entry = files.map((f, i) => `export * as m${i} from ${JSON.stringify(f)};`).join('\n');
	await esbuild.build({
		stdin: { contents: entry, resolveDir: dir, sourcefile: 'drizzle-firebird-schema.ts', loader: 'ts' },
		bundle: true,
		platform: 'node',
		format: 'esm',
		packages: 'external',
		outfile: out,
		logLevel: 'silent',
	});
	try {
		const mod = (await import(pathToFileURL(out).href)) as Record<string, Record<string, unknown>>;
		return files.map((_, i) => mod[`m${i}`]!);
	} finally {
		unlinkSync(out);
	}
}

export async function loadConfig(path?: string, cwd = process.cwd()): Promise<{ config: FirebirdKitConfig; base: string; file: string }> {
	const file = path ? resolve(cwd, path) : CONFIG_FILES.map((f) => join(cwd, f)).find((f) => existsSync(f));
	if (!file || !existsSync(file)) {
		throw new Error(`drizzle-firebird kit: no config file. Create ${CONFIG_FILES[0]} or pass --config <file>.`);
	}
	const [mod] = await importModules([file]);
	const config = (mod!.default ?? mod) as FirebirdKitConfig;
	if (!config || typeof config !== 'object' || !config.schema) {
		throw new Error(`drizzle-firebird kit: ${relative(cwd, file)} must export default defineConfig({ schema, out, … })`);
	}
	return { config, base: dirname(file), file };
}
