import {
	tableKey,
	type FirebirdFunctionSnapshot,
	type FirebirdPackageSnapshot,
	type FirebirdParameterSnapshot,
	type FirebirdProcedureSnapshot,
	type FirebirdSnapshot,
	type FirebirdTriggerSnapshot,
	type FirebirdViewSnapshot,
} from './snapshot.js';

/*
 * Triggers, procedures and functions. Firebird records what PSQL uses:
 *
 *  - a column a trigger or routine uses can't be dropped or renamed (its type
 *    can change);
 *  - a routine another one, a view or a trigger uses can't be dropped, but
 *    `CREATE OR ALTER` may change its signature;
 *  - `CREATE OR ALTER` with an empty body keeps the signature and frees what
 *    the routine used.
 *
 * So, around the table and view changes: triggers that use what changes are
 * dropped first and created last; routines that use it get an empty body
 * first (their old signature) and their real body last. A routine that a view
 * or another routine created here uses gets its new signature with an empty
 * body before the views, and its real body after them (as isql's extract does).
 *
 * Packages: what a package uses is recorded against its body, and what uses
 * a package's routines against its header. `DROP PACKAGE BODY` frees what
 * the body used; `ALTER PACKAGE` (a new header) is allowed while others use
 * the package, but leaves its body to be created again. A procedure or
 * function compiled while its package has no body fails later with
 * "Statement format outdated" (views and triggers don't). So headers are
 * created or altered with the routines' declarations, bodies right after the
 * views and before the routines' bodies; routines a body calls are declared
 * (empty) first. A body that uses what changes is dropped first.
 */

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const qt = (t: { name: string; schema?: string }) => (t.schema ? `${q(t.schema)}.${q(t.name)}` : q(t.name));

/** Whether PSQL or a query names an object: quoted, or unquoted in any case. */
export function mentions(text: string, name: string): boolean {
	if (text.includes(q(name))) return true;
	if (!/^[A-Z_][A-Z0-9_$]*$/.test(name)) return false;
	return new RegExp(`(^|[^A-Za-z0-9_$"])${name.replace(/\$/g, '\\$')}($|[^A-Za-z0-9_$"])`, 'i').test(text);
}

type Routine = { kind: 'PROCEDURE'; snap: FirebirdProcedureSnapshot } | { kind: 'FUNCTION'; snap: FirebirdFunctionSnapshot };

function parameter(p: FirebirdParameterSnapshot): string {
	return `${q(p.name)} ${p.type}${p.notNull ? ' NOT NULL' : ''}${p.default !== undefined ? ` = ${p.default}` : ''}`;
}

function signature(r: Routine): string {
	if (r.kind === 'PROCEDURE') {
		const { input, output } = r.snap;
		return `${input.length ? ` (${input.map(parameter).join(', ')})` : ''}${output.length ? `\nRETURNS (${output.map(parameter).join(', ')})` : ''}`;
	}
	const { input, returns, deterministic } = r.snap;
	return `${input.length ? ` (${input.map(parameter).join(', ')})` : ''}\nRETURNS ${returns}${deterministic ? ' DETERMINISTIC' : ''}`;
}

/** A body with no dependencies; a selectable procedure keeps `SUSPEND`, as isql writes it. */
function stubBody(r: Routine): string {
	if (r.kind === 'FUNCTION') return 'BEGIN\n  RETURN NULL;\nEND';
	return r.snap.output.length ? 'BEGIN\n  SUSPEND;\nEND' : 'BEGIN\nEND';
}

/** `SQL SECURITY` on its own line, or nothing. `CREATE OR ALTER` without it resets routines and packages to the default (not triggers). */
const security = (o: { sqlSecurity?: 'definer' | 'invoker' }) => (o.sqlSecurity ? `\nSQL SECURITY ${o.sqlSecurity.toUpperCase()}` : '');

function routineDDL(r: Routine, verb: 'CREATE' | 'CREATE OR ALTER', body = r.snap.body): string {
	return `${verb} ${r.kind} ${qt(r.snap)}${signature(r)}${security(r.snap)}\nAS\n${body};`;
}

export function triggerDDL(t: FirebirdTriggerSnapshot, verb: 'CREATE' | 'CREATE OR ALTER' = 'CREATE'): string {
	const on = qt({ name: t.table, schema: t.schema });
	const events = t.events.map((e) => e.toUpperCase()).join(' OR ');
	return `${verb} TRIGGER ${qt(t)} FOR ${on}\n${t.active ? 'ACTIVE' : 'INACTIVE'} ${t.timing.toUpperCase()} ${events} POSITION ${t.position}${security(t)}\nAS\n${t.body};`;
}

function routines(snapshot: FirebirdSnapshot): Map<string, Routine> {
	const all = new Map<string, Routine>();
	for (const [key, snap] of Object.entries(snapshot.procedures ?? {})) all.set(`PROCEDURE\0${key}`, { kind: 'PROCEDURE', snap });
	for (const [key, snap] of Object.entries(snapshot.functions ?? {})) all.set(`FUNCTION\0${key}`, { kind: 'FUNCTION', snap });
	return all;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameSignature = (a: Routine, b: Routine) => signature(a) === signature(b);

export interface FirebirdPsqlDiff {
	/** Before anything else changes. */
	dropTriggers: string[];
	/** Empty bodies for routines that use what changes (before views and tables). */
	freeRoutines: string[];
	/** After the views are dropped. */
	dropRoutines: string[];
	/** After the tables, before the views are created. */
	declareRoutines: string[];
	/** After the views are created. */
	routineBodies: string[];
	createTriggers: string[];
}

export interface FirebirdPsqlContext {
	/** Tables whose columns are dropped, renamed or retyped, and dropped tables. */
	touchedTables: Set<string>;
	/** Objects dropped or rebuilt (tables, views, sequences): PSQL that names them is rebuilt. */
	changed: Array<{ name: string; schema?: string }>;
	/** Views created or rebuilt, which may read routines. */
	creatingViews: FirebirdViewSnapshot[];
}

/** Routines and packages dropped: needed before the views are diffed, which rebuild views that read them. */
export function droppedRoutines(prev: FirebirdSnapshot, next: FirebirdSnapshot): Array<{ name: string; schema?: string }> {
	const after = routines(next);
	const nextPackages = next.packages ?? {};
	return [
		...[...routines(prev)].filter(([key]) => !after.has(key)).map(([, r]) => r.snap),
		...Object.entries(prev.packages ?? {}).filter(([key]) => !(key in nextPackages)).map(([, p]) => p),
	];
}

const packageDDL = (p: FirebirdPackageSnapshot, verb: 'CREATE' | 'ALTER') => `${verb} PACKAGE ${qt(p)}${security(p)}\nAS\n${p.header};`;
const packageBodyDDL = (p: FirebirdPackageSnapshot, verb: 'CREATE' | 'RECREATE') => `${verb} PACKAGE BODY ${qt(p)}\nAS\n${p.body};`;

export function diffPsql(prev: FirebirdSnapshot, next: FirebirdSnapshot, context: FirebirdPsqlContext, warnings: string[]): FirebirdPsqlDiff {
	const before = routines(prev);
	const after = routines(next);
	const dropped = [...before].filter(([key]) => !after.has(key));
	const prevPackages = prev.packages ?? {};
	const nextPackages = next.packages ?? {};
	const droppedPackages = Object.entries(prevPackages).filter(([key]) => !(key in nextPackages));
	const changedNames = [...context.changed, ...dropped.map(([, r]) => r.snap), ...droppedPackages.map(([, p]) => p)];
	const usesChanged = (text: string, self?: string) => changedNames.some((c) => c.name !== self && mentions(text, c.name));

	const result: FirebirdPsqlDiff = {
		dropTriggers: [],
		freeRoutines: [],
		dropRoutines: [],
		declareRoutines: [],
		routineBodies: [],
		createTriggers: [],
	};

	/* ---- routines ---- */
	const created = [...after].filter(([key]) => !before.has(key));
	const changed = [...after].filter(([key, r]) => before.has(key) && !same(before.get(key)!.snap, r.snap));
	// existing routines whose old body uses something that changes: freed first
	const dependent = [...after].filter(([key]) => before.has(key) && usesChanged(before.get(key)!.snap.body, before.get(key)!.snap.name));
	for (const [key] of dependent) {
		const old = before.get(key)!;
		result.freeRoutines.push(routineDDL(old, 'CREATE OR ALTER', stubBody(old)));
	}
	// dropped routines that use other dropped ones are freed first, so the drops can go in any order
	for (const [, r] of dropped) {
		if (dropped.some(([, o]) => o !== r && mentions(r.snap.body, o.snap.name))) result.freeRoutines.push(routineDDL(r, 'CREATE OR ALTER', stubBody(r)));
		result.dropRoutines.push(`DROP ${r.kind} ${qt(r.snap)};`);
	}
	if (dropped.length) warnings.push(`Drops ${dropped.map(([, r]) => `${r.kind.toLowerCase()} ${tableKey(r.snap)}`).join(', ')}.`);

	/* ---- packages ---- */
	// bodies freed first: dropped with their package, or using what changes
	const packageBodies: string[] = [];
	const declarePackages: string[] = [];
	for (const [, p] of droppedPackages) {
		if (p.body !== undefined) result.freeRoutines.push(`DROP PACKAGE BODY ${qt(p)};`);
		result.dropRoutines.push(`DROP PACKAGE ${qt(p)};`);
	}
	if (droppedPackages.length) warnings.push(`Drops ${droppedPackages.map(([key]) => `package ${key}`).join(', ')}.`);
	for (const [key, p] of Object.entries(nextPackages)) {
		const old = prevPackages[key];
		if (!old) {
			declarePackages.push(packageDDL(p, 'CREATE'));
			if (p.body !== undefined) packageBodies.push(packageBodyDDL(p, 'CREATE'));
			continue;
		}
		const headerChanged = old.header !== p.header || old.sqlSecurity !== p.sqlSecurity;
		// ALTER PACKAGE leaves the body to be created again: drop it first when it uses what changes
		const freed = old.body !== undefined && (usesChanged(old.body, old.name) || p.body === undefined);
		if (freed) result.freeRoutines.push(`DROP PACKAGE BODY ${qt(old)};`);
		if (headerChanged) declarePackages.push(packageDDL(p, 'ALTER'));
		if (p.body === undefined) continue;
		if (freed || old.body === undefined) packageBodies.push(packageBodyDDL(p, 'CREATE'));
		else if (headerChanged || old.body !== p.body) packageBodies.push(packageBodyDDL(p, 'RECREATE'));
	}

	const late = new Map<string, Routine>([...created, ...changed, ...dependent]);
	const lateKeys = [...late.keys()];
	for (const [key, r] of late) {
		const name = r.snap.name;
		const usedHere =
			context.creatingViews.some((v) => mentions(v.definition, name)) ||
			lateKeys.some((k) => k !== key && mentions(late.get(k)!.snap.body, name)) ||
			packageBodies.some((b) => mentions(b, name));
		const isNew = !before.has(key);
		if (usedHere && (isNew || !sameSignature(before.get(key)!, r))) {
			result.declareRoutines.push(routineDDL(r, isNew ? 'CREATE' : 'CREATE OR ALTER', stubBody(r)));
			result.routineBodies.push(routineDDL(r, 'CREATE OR ALTER'));
		} else {
			result.routineBodies.push(routineDDL(r, isNew ? 'CREATE' : 'CREATE OR ALTER'));
		}
	}
	// headers before the routines' declarations; bodies before the routines' bodies, which may call them
	result.declareRoutines.unshift(...declarePackages);
	result.routineBodies.unshift(...packageBodies);

	/* ---- triggers ---- */
	const prevTriggers = prev.triggers ?? {};
	const nextTriggers = next.triggers ?? {};
	const droppedTables = new Set(Object.keys(prev.tables).filter((k) => !(k in next.tables)));
	const tableOf = (t: FirebirdTriggerSnapshot) => tableKey({ name: t.table, schema: t.schema });
	for (const [key, t] of Object.entries(prevTriggers)) {
		const now = nextTriggers[key];
		// dropped explicitly, even with its table: it may use a routine dropped before the table
		const moved = now && tableOf(now) !== tableOf(t);
		const dependentTrigger = context.touchedTables.has(tableOf(t)) || droppedTables.has(tableOf(t)) || usesChanged(t.body);
		if (!now || moved || dependentTrigger) {
			result.dropTriggers.push(`DROP TRIGGER ${qt(t)};`);
			if (now) result.createTriggers.push(triggerDDL(now));
		} else if (!same(t, now)) {
			result.createTriggers.push(triggerDDL(now, 'CREATE OR ALTER'));
			// CREATE OR ALTER keeps a trigger's SQL SECURITY when it has none
			if (t.sqlSecurity && !now.sqlSecurity) result.createTriggers.push(`ALTER TRIGGER ${qt(now)} DROP SQL SECURITY;`);
		}
	}
	for (const [key, t] of Object.entries(nextTriggers)) if (!(key in prevTriggers)) result.createTriggers.push(triggerDDL(t));
	return result;
}
