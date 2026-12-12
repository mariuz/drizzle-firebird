import type { FirebirdIdentifierCase } from '../dialect.js';
import {
	domainRef,
	shortName,
	tableKey,
	type FirebirdColumnSnapshot,
	type FirebirdParameterSnapshot,
	type FirebirdSnapshot,
	type FirebirdTableSnapshot,
} from './snapshot.js';

/*
 * A drizzle-firebird schema module (TypeScript) for a snapshot, as `pull`
 * writes it. Reading the module back with fromSchema() gives the same
 * snapshot, so a `generate` right after a `pull` has nothing to do.
 */

export interface FirebirdCodegenOptions {
	/** As in drizzle(). With `'upper'` (default), upper-case names are written in lower case. */
	identifierCase?: FirebirdIdentifierCase;
	/** Legacy UDF declarations (from introspect()), written as a comment. */
	externalFunctions?: string[];
}

const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const RESERVED = new Set(
	('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in ' +
		'instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface ' +
		'package private protected public await sql').split(' '),
);

const str = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const tpl = (s: string) => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

function camel(name: string): string {
	const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
	let id = parts.map((p, i) => (i === 0 ? p.toLowerCase() : p[0]!.toUpperCase() + p.slice(1).toLowerCase())).join('') || 'x';
	if (/^\d/.test(id)) id = `_${id}`;
	return RESERVED.has(id) ? `${id}_` : id;
}

function unique(base: string, taken: Set<string>): string {
	let name = base;
	for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
	taken.add(name);
	return name;
}

interface Builder {
	/** The call, e.g. `varchar('name', { length: 50 })`. */
	call: string;
	imports: string[];
	/** What `.default()` takes for a literal of this column, if anything. */
	literal?: 'string' | 'number' | 'boolean';
}

function builder(column: FirebirdColumnSnapshot, name: string): Builder {
	const n = str(name);
	const t = column.type;
	const simple = (fn: string, literal?: Builder['literal'], options = ''): Builder => ({
		call: `${fn}(${n}${options})`,
		imports: [fn],
		literal,
	});
	let m: RegExpExecArray | null;
	switch (t) {
		case 'INTEGER':
			return simple('integer', 'number');
		case 'SMALLINT':
			return simple('smallint', 'number');
		case 'BIGINT':
			return simple('bigint', 'number', ", { mode: 'number' }");
		case 'INT128':
			return simple('int128');
		case 'BOOLEAN':
			return simple('boolean', 'boolean');
		case 'FLOAT':
			return simple('real', 'number');
		case 'DOUBLE PRECISION':
			return simple('doublePrecision', 'number');
		case 'DATE':
			return simple('date');
		case 'TIME':
			return simple('time');
		case 'TIME WITH TIME ZONE':
			return simple('time', undefined, ', { withTimezone: true }');
		case 'TIMESTAMP':
			return simple('timestamp');
		case 'TIMESTAMP WITH TIME ZONE':
			return simple('timestamp', undefined, ', { withTimezone: true }');
		case 'DECFLOAT(34)':
			return simple('decfloat', 'string');
		case 'DECFLOAT(16)':
			return simple('decfloat', 'string', ', { precision: 16 }');
		case 'BLOB SUB_TYPE TEXT':
			return simple('text', 'string');
		case 'BLOB SUB_TYPE BINARY':
			return simple('blob');
		case 'CHAR(16) CHARACTER SET OCTETS':
			return simple('uuid');
	}
	if ((m = /^NUMERIC\((\d+), (\d+)\)$/.exec(t))) return simple('numeric', 'string', `, { precision: ${m[1]}, scale: ${m[2]} }`);
	if ((m = /^(CHAR|VARCHAR)\((\d+)\)$/.exec(t))) return simple(m[1] === 'CHAR' ? 'char' : 'varchar', 'string', `, { length: ${m[2]} }`);
	// anything else keeps its exact type
	return { call: `firebirdType(${str(t)})(${n})`, imports: ['customType'] };
}

function defaultCall(column: FirebirdColumnSnapshot, b: Builder): { call: string; sql: boolean } {
	const d = column.default!;
	const quoted = /^'((?:[^']|'')*)'$/s.exec(d);
	if (quoted && b.literal === 'string') return { call: `.default(${str(quoted[1]!.replace(/''/g, "'"))})`, sql: false };
	if (b.literal === 'number' && /^-?\d+(\.\d+)?$/.test(d) && String(Number(d)) === d) return { call: `.default(${d})`, sql: false };
	if (b.literal === 'boolean' && (d === 'TRUE' || d === 'FALSE')) return { call: `.default(${d.toLowerCase()})`, sql: false };
	return { call: `.default(sql\`${tpl(d)}\`)`, sql: true };
}

export interface FirebirdCodegen {
	source: string;
	warnings: string[];
}

export function generateSchemaSource(snapshot: FirebirdSnapshot, options: FirebirdCodegenOptions = {}): FirebirdCodegen {
	const upper = (options.identifierCase ?? 'upper') === 'upper';
	const warnings: string[] = [];
	const unreachable = new Set<string>();
	/** The name to write so the dialect's quoting gives back the stored one. */
	const nameOf = (stored: string) => {
		if (!upper) return stored;
		if (/^[A-Z_][A-Z0-9_$]*$/.test(stored)) return stored.toLowerCase();
		if (SIMPLE_IDENTIFIER.test(stored)) unreachable.add(stored); // would be folded to upper case
		return stored;
	};

	const imports = new Set<string>();
	let usesSql = false;
	/** A default as SQL text → the value to write: a JS literal when it is one, else sql`…`. */
	const sqlValue = (d: string) => {
		const quoted = /^'((?:[^']|'')*)'$/s.exec(d);
		if (quoted) return str(quoted[1]!.replace(/''/g, "'"));
		if (/^-?\d+(\.\d+)?$/.test(d) && String(Number(d)) === d) return d;
		if (/^(TRUE|FALSE|NULL)$/i.test(d)) return d.toLowerCase();
		usesSql = true;
		return `sql\`${tpl(d)}\``;
	};
	const vars = new Set<string>();
	const tableVars = new Map<string, string>();
	const schemaVars = new Map<string, string>();
	const columnProps = new Map<string, Map<string, string>>();

	const tables = Object.values(snapshot.tables);
	for (const schema of snapshot.schemas) schemaVars.set(schema, unique(camel(`${schema}_schema`), vars));
	for (const table of tables) {
		tableVars.set(tableKey(table), unique(camel(table.name), vars));
		const props = new Map<string, string>();
		const taken = new Set<string>();
		for (const column of Object.keys(table.columns)) props.set(column, unique(camel(column), taken));
		columnProps.set(tableKey(table), props);
	}

	const blocks: string[] = [];
	if (snapshot.schemas.length) {
		imports.add('firebirdSchema');
		for (const [schema, v] of schemaVars) blocks.push(`export const ${v} = firebirdSchema(${str(nameOf(schema))});`);
	}

	for (const sequence of Object.values(snapshot.sequences ?? {})) {
		const v = unique(camel(sequence.name), vars);
		const options = [
			...(sequence.startWith !== undefined ? [`startWith: ${sequence.startWith}`] : []),
			...(sequence.increment !== undefined ? [`increment: ${sequence.increment}`] : []),
		];
		const factory = sequence.schema ? `${schemaVars.get(sequence.schema)}.sequence` : 'firebirdSequence';
		if (!sequence.schema) imports.add('firebirdSequence');
		blocks.push(`export const ${v} = ${factory}(${str(nameOf(sequence.name))}${options.length ? `, { ${options.join(', ')} }` : ''});`);
	}

	const domainVars = new Map<string, string>();
	for (const domain of Object.values(snapshot.domains ?? {})) {
		imports.add('firebirdDomain');
		const v = unique(camel(domain.name), vars);
		domainVars.set(domainRef(domain), v);
		const options = [`type: ${str(domain.type.toLowerCase())}`];
		if (domain.schema) options.unshift(`schema: ${schemaVars.get(domain.schema)}`);
		if (domain.notNull) options.push('notNull: true');
		if (domain.default !== undefined) options.push(`default: ${sqlValue(domain.default)}`);
		if (domain.check !== undefined) {
			usesSql = true;
			options.push(`check: sql\`${tpl(domain.check)}\``);
		}
		blocks.push(`export const ${v} = firebirdDomain(${str(nameOf(domain.name))}, { ${options.join(', ')} });`);
	}

	for (const table of tables) {
		const key = tableKey(table);
		const props = columnProps.get(key)!;
		const prop = (column: string) => `t.${props.get(column) ?? column}`;
		const pk = table.primaryKey;
		const inlinePk = pk && pk.columns.length === 1 && pk.name === shortName(`${table.name}_PKEY`) && upper;

		const columnLines = Object.values(table.columns).map((column) => {
			const domainVar = domainVars.get(column.type);
			const b: Builder = domainVar ? { call: `${domainVar}(${str(nameOf(column.name))})`, imports: [] } : builder(column, nameOf(column.name));
			for (const i of b.imports) imports.add(i);
			let call = b.call;
			if (inlinePk && pk!.columns[0] === column.name) call += '.primaryKey()';
			const identityOptions = [
				...(column.identityStart !== undefined ? [`startWith: ${column.identityStart}`] : []),
				...(column.identityIncrement !== undefined ? [`increment: ${column.identityIncrement}`] : []),
			];
			const io = identityOptions.length ? `{ ${identityOptions.join(', ')} }` : '';
			if (column.generated !== undefined) {
				usesSql = true;
				call += `.generatedAlwaysAs(sql\`${tpl(column.generated)}\`)`;
				return `\t${props.get(column.name)}: ${call},`;
			}
			if (column.identity === 'byDefault') call += `.generatedByDefaultAsIdentity(${io})`;
			else if (column.identity === 'always') call += `.generatedAlwaysAsIdentity(${io})`;
			else if (column.notNull && !(inlinePk && pk!.columns[0] === column.name)) call += '.notNull()';
			if (column.default !== undefined && !column.identity) {
				const d = defaultCall(column, b);
				usesSql ||= d.sql;
				call += d.call;
			}
			return `\t${props.get(column.name)}: ${call},`;
		});

		const extras: string[] = [];
		if (pk && !inlinePk) {
			imports.add('primaryKey');
			extras.push(`primaryKey({ name: ${str(nameOf(pk.name))}, columns: [${pk.columns.map(prop).join(', ')}] })`);
		}
		for (const u of Object.values(table.uniques)) {
			imports.add('unique');
			extras.push(`unique(${str(nameOf(u.name))}).on(${u.columns.map(prop).join(', ')})`);
		}
		for (const index of Object.values(table.indexes)) {
			const fn = index.unique ? 'uniqueIndex' : 'index';
			imports.add(fn);
			if (index.expression !== undefined) usesSql = true;
			const columns =
				index.expression !== undefined
					? `sql\`${tpl(index.expression)}${index.descending ? ' desc' : ''}\``
					: index.columns.map((c) => (index.descending ? `${prop(c)}.desc()` : prop(c))).join(', ');
			let call = `${fn}(${str(nameOf(index.name))}).on(${columns})`;
			if (index.where) {
				usesSql = true;
				call += `.where(sql\`${tpl(index.where)}\`)`;
			}
			extras.push(call);
		}
		for (const c of Object.values(table.checks)) {
			imports.add('check');
			usesSql = true;
			extras.push(`check(${str(nameOf(c.name))}, sql\`${tpl(c.value)}\`)`);
		}
		for (const fk of Object.values(table.foreignKeys)) {
			imports.add('foreignKey');
			const targetKey = tableKey({ name: fk.tableTo, schema: fk.schemaTo });
			const targetVar = tableVars.get(targetKey);
			if (!targetVar) {
				warnings.push(`${key}: foreign key ${fk.name} references ${targetKey}, which was not pulled; left out`);
				continue;
			}
			const targetProps = columnProps.get(targetKey)!;
			const target = (c: string) => (targetKey === key ? prop(c) : `${targetVar}.${targetProps.get(c) ?? c}`);
			let call = `foreignKey({ name: ${str(nameOf(fk.name))}, columns: [${fk.columns.map(prop).join(', ')}], foreignColumns: [${fk.columnsTo.map(target).join(', ')}] })`;
			if (fk.onDelete !== 'no action') call += `.onDelete(${str(fk.onDelete)})`;
			if (fk.onUpdate !== 'no action') call += `.onUpdate(${str(fk.onUpdate)})`;
			extras.push(call);
		}
		if (table.sqlSecurity) {
			imports.add('sqlSecurity');
			extras.push(`sqlSecurity(${str(table.sqlSecurity)})`);
		}

		const v = tableVars.get(key)!;
		const factory = table.schema ? `${schemaVars.get(table.schema)}.table` : 'firebirdTable';
		if (!table.schema) imports.add('firebirdTable');
		const extra = extras.length ? `, (t) => [\n\t${extras.join(',\n\t')},\n]` : '';
		blocks.push(`export const ${v} = ${factory}(${str(nameOf(table.name))}, {\n${columnLines.join('\n')}\n}${extra});`);
	}

	for (const view of Object.values(snapshot.views ?? {})) {
		const v = unique(camel(view.name), vars);
		const taken = new Set<string>();
		const columnLines = Object.values(view.columns ?? {}).map((column) => {
			const b = builder({ name: column.name, type: column.type, notNull: false }, nameOf(column.name));
			for (const i of b.imports) imports.add(i);
			return `\t${unique(camel(column.name), taken)}: ${b.call},`;
		});
		if (!columnLines.length) warnings.push(`view ${tableKey(view)}: no columns were read; typed as an empty view`);
		const factory = view.schema ? `${schemaVars.get(view.schema)}.view` : 'firebirdView';
		if (!view.schema) imports.add('firebirdView');
		usesSql = true;
		blocks.push(
			`export const ${v} = ${factory}(${str(nameOf(view.name))}, {\n${columnLines.join('\n')}\n}).as(sql\`${tpl(view.definition)}\`);`,
		);
	}

	const key = (name: string) => (SIMPLE_IDENTIFIER.test(name) && !RESERVED.has(name) ? name : str(name));
	const parameterValue = (p: FirebirdParameterSnapshot) => {
		const type = str(p.type.toLowerCase());
		if (!p.notNull && p.default === undefined) return type;
		const parts = [`type: ${type}`];
		if (p.notNull) parts.push('notNull: true');
		if (p.default !== undefined) parts.push(`default: ${sqlValue(p.default)}`);
		return `{ ${parts.join(', ')} }`;
	};
	const parameters = (list: FirebirdParameterSnapshot[]) =>
		`{ ${list.map((p) => `${key(nameOf(p.name))}: ${parameterValue(p)}`).join(', ')} }`;
	const body = (text: string) => `\`${tpl(text)}\``;
	const schemaOption = (schema: string | undefined) => (schema ? [`schema: ${schemaVars.get(schema)}`] : []);
	const securityOption = (o: { sqlSecurity?: string }) => (o.sqlSecurity ? [`sqlSecurity: ${str(o.sqlSecurity)}`] : []);

	for (const fn of Object.values(snapshot.functions ?? {})) {
		imports.add('firebirdFunction');
		const options = [
			...schemaOption(fn.schema),
			...(fn.input.length ? [`input: ${parameters(fn.input)}`] : []),
			`returns: ${str(fn.returns.toLowerCase())}`,
			...(fn.deterministic ? ['deterministic: true'] : []),
			...securityOption(fn),
			`body: ${body(fn.body)}`,
		];
		blocks.push(`export const ${unique(camel(fn.name), vars)} = firebirdFunction(${str(nameOf(fn.name))}, {\n\t${options.join(',\n\t')},\n});`);
	}
	for (const procedure of Object.values(snapshot.procedures ?? {})) {
		imports.add('firebirdProcedure');
		const options = [
			...schemaOption(procedure.schema),
			...(procedure.input.length ? [`input: ${parameters(procedure.input)}`] : []),
			...(procedure.output.length ? [`output: ${parameters(procedure.output)}`] : []),
			...securityOption(procedure),
			`body: ${body(procedure.body)}`,
		];
		blocks.push(
			`export const ${unique(camel(procedure.name), vars)} = firebirdProcedure(${str(nameOf(procedure.name))}, {\n\t${options.join(',\n\t')},\n});`,
		);
	}
	for (const pkg of Object.values(snapshot.packages ?? {})) {
		imports.add('firebirdPackage');
		const options = [...schemaOption(pkg.schema), ...securityOption(pkg), `header: ${body(pkg.header)}`, ...(pkg.body !== undefined ? [`body: ${body(pkg.body)}`] : [])];
		blocks.push(`export const ${unique(camel(pkg.name), vars)} = firebirdPackage(${str(nameOf(pkg.name))}, {\n\t${options.join(',\n\t')},\n});`);
	}
	for (const trigger of Object.values(snapshot.triggers ?? {})) {
		const tableVar = tableVars.get(tableKey({ name: trigger.table, schema: trigger.schema }));
		if (!tableVar) {
			warnings.push(`trigger ${tableKey(trigger)} is on ${trigger.table}, which was not pulled; left out`);
			continue;
		}
		imports.add('firebirdTrigger');
		const events = trigger.events.length === 1 ? str(trigger.events[0]!) : `[${trigger.events.map(str).join(', ')}]`;
		const options = [
			`table: ${tableVar}`,
			`timing: ${str(trigger.timing)}`,
			`events: ${events}`,
			...(trigger.position ? [`position: ${trigger.position}`] : []),
			...(trigger.active ? [] : ['active: false']),
			...securityOption(trigger),
			`body: ${body(trigger.body)}`,
		];
		blocks.push(`export const ${unique(camel(trigger.name), vars)} = firebirdTrigger(${str(nameOf(trigger.name))}, {\n\t${options.join(',\n\t')},\n});`);
	}

	if (unreachable.size) {
		throw new Error(
			`drizzle-firebird kit: names with lower-case letters (${[...unreachable].slice(0, 5).join(', ')}${unreachable.size > 5 ? ', …' : ''}) ` +
				"can't be written with identifierCase 'upper', which upper-cases them. Pull with identifierCase: 'preserve' " +
				"and use the same option in drizzle().",
		);
	}

	const header = [
		'// Generated by drizzle-firebird pull. Edit freely: `drizzle-firebird generate` diffs it against the database snapshot.',
	];
	if (usesSql) header.push("import { sql } from 'drizzle-orm';");
	header.push(`import { ${[...imports].sort().join(', ')} } from 'drizzle-firebird';`);
	if (imports.has('customType')) {
		header.push(
			'',
			'/** A column of a Firebird type drizzle-firebird has no builder for, kept as it is. */',
			'const firebirdType = (dataType: string) => customType<{ data: unknown; driverData: unknown }>({ dataType: () => dataType });',
		);
	}
	if (options.externalFunctions?.length) {
		const lines = options.externalFunctions.join('\n\n').replace(/\*\//g, '*\\/').split('\n');
		blocks.push(
			[
				'/*',
				' * Legacy UDFs in the database. generate and push leave them alone; to declare',
				' * them in another database, put these statements in a --custom migration.',
				' *',
				...lines.map((line) => (line ? ` * ${line}` : ' *')),
				' */',
			].join('\n'),
		);
	}
	return { source: `${header.join('\n')}\n\n${blocks.join('\n\n')}\n`, warnings };
}
