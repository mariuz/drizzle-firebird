import type { FirebirdSnapshot } from './snapshot.js';

/*
 * tablesFilter / schemaFilter, as in drizzle-kit: which database objects the
 * kit manages. `pull` writes only those; `push` creates, changes and drops
 * only those, so anything else in the database is left alone.
 */

export interface FirebirdObjectFilter {
	/**
	 * Names of the tables, views, sequences, procedures, functions and packages to
	 * manage (a trigger goes with its table): globs (`*`, `?`),
	 * matched case-insensitively against the name as stored. A pattern that
	 * starts with `!` excludes. With only exclusions, everything else is in.
	 */
	tablesFilter?: string | string[];
	/** Firebird 6 schemas to manage (globs, `!` excludes). Objects outside a schema are in `PUBLIC`. */
	schemaFilter?: string | string[];
}

function glob(pattern: string): RegExp {
	const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
	return new RegExp(`^${body}$`, 'i');
}

/** A predicate for a filter: true when the name is in. No patterns: everything is in. */
export function matcher(patterns: string | string[] | undefined): (name: string) => boolean {
	const list = (Array.isArray(patterns) ? patterns : patterns === undefined ? [] : [patterns]).map((p) => p.trim()).filter(Boolean);
	const include = list.filter((p) => !p.startsWith('!')).map(glob);
	const exclude = list.filter((p) => p.startsWith('!')).map((p) => glob(p.slice(1)));
	return (name) => (include.length === 0 || include.some((r) => r.test(name))) && !exclude.some((r) => r.test(name));
}

export function hasFilter(filter: FirebirdObjectFilter): boolean {
	const set = (p: string | string[] | undefined) => (Array.isArray(p) ? p.length > 0 : !!p);
	return set(filter.tablesFilter) || set(filter.schemaFilter);
}

/**
 * The snapshot with only the objects the filter selects. A schema stays when
 * it passes `schemaFilter` and none of its objects were filtered out: a schema
 * still holding objects the kit does not manage is never dropped.
 */
export function filterSnapshot(snapshot: FirebirdSnapshot, filter: FirebirdObjectFilter): FirebirdSnapshot {
	if (!hasFilter(filter)) return snapshot;
	const nameIn = matcher(filter.tablesFilter);
	const schemaIn = matcher(filter.schemaFilter);
	const left = new Set<string>();
	const pick = <T extends { name: string; schema?: string }>(items: Record<string, T> | undefined): Record<string, T> => {
		const kept: Record<string, T> = {};
		for (const [key, item] of Object.entries(items ?? {})) {
			if (schemaIn(item.schema ?? 'PUBLIC') && nameIn(item.name)) kept[key] = item;
			else if (item.schema) left.add(item.schema);
		}
		return kept;
	};
	const tables = pick(snapshot.tables);
	const views = pick(snapshot.views);
	const sequences = pick(snapshot.sequences);
	// domains are types: only the schema filter applies
	const domains = Object.fromEntries(Object.entries(snapshot.domains ?? {}).filter(([, d]) => schemaIn(d.schema ?? 'PUBLIC')));
	const procedures = pick(snapshot.procedures);
	const functions = pick(snapshot.functions);
	const packages = pick(snapshot.packages);
	const triggers = Object.fromEntries(
		Object.entries(snapshot.triggers ?? {}).filter(([, t]) => {
			const kept = schemaIn(t.schema ?? 'PUBLIC') && nameIn(t.table);
			if (!kept && t.schema) left.add(t.schema);
			return kept;
		}),
	);
	return {
		...snapshot,
		schemas: snapshot.schemas.filter((s) => schemaIn(s) && !left.has(s)),
		tables,
		views,
		sequences,
		domains,
		triggers,
		procedures,
		functions,
		packages,
	};
}
