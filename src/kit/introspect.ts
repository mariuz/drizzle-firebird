import {
	domainRef,
	emptySnapshot,
	type FirebirdDomainSnapshot,
	psql,
	tableKey,
	triggerEvents,
	type FirebirdFunctionSnapshot,
	type FirebirdPackageSnapshot,
	type FirebirdParameterSnapshot,
	type FirebirdProcedureSnapshot,
	type FirebirdReferentialAction,
	type FirebirdTriggerSnapshot,
	type FirebirdSnapshot,
	type FirebirdSequenceSnapshot,
	type FirebirdTableSnapshot,
	type FirebirdViewSnapshot,
} from './snapshot.js';

/*
 * Read a database's structure from its system tables into a snapshot. The
 * rows of each system table are fetched once and joined here, so the same
 * code reads Firebird 3, 4, 5 and 6 (where every name also has a schema).
 */

/** Runs a query and returns rows as objects (node-firebird `queryAsync` with blobAsText). */
export type FirebirdIntrospectionQuery = (sql: string) => Promise<Array<Record<string, unknown>>>;

export interface FirebirdIntrospectOptions {
	/** Tables to leave out, as stored (e.g. the migrations table). */
	exclude?: string[];
}

const str = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v).trim());
const num = (v: unknown): number | undefined => (v === null || v === undefined ? undefined : Number(v));

const RULES: Record<string, FirebirdReferentialAction> = {
	CASCADE: 'cascade',
	'SET NULL': 'set null',
	'SET DEFAULT': 'set default',
	RESTRICT: 'no action',
	'NO ACTION': 'no action',
};

function fieldType(f: Record<string, unknown>, charsetOf: (id: number) => string | undefined, defaultCharset: string): string {
	const type = num(f.FIELD_TYPE)!;
	const sub = num(f.FIELD_SUB_TYPE) ?? 0;
	const scale = -(num(f.FIELD_SCALE) ?? 0);
	const precision = num(f.FIELD_PRECISION);
	const charset = () => {
		const id = num(f.CHARACTER_SET_ID);
		const name = id === undefined ? undefined : charsetOf(id);
		return name && name !== defaultCharset ? ` CHARACTER SET ${name}` : '';
	};
	switch (type) {
		case 7:
		case 8:
		case 16:
		case 26:
			if (sub === 1 || sub === 2 || scale > 0) {
				return `${sub === 2 ? 'DECIMAL' : 'NUMERIC'}(${precision ?? 18}, ${scale})`;
			}
			return { 7: 'SMALLINT', 8: 'INTEGER', 16: 'BIGINT', 26: 'INT128' }[type]!;
		case 10:
			return 'FLOAT';
		case 27:
			return 'DOUBLE PRECISION';
		case 12:
			return 'DATE';
		case 13:
			return 'TIME';
		case 35:
			return 'TIMESTAMP';
		case 28:
			return 'TIME WITH TIME ZONE';
		case 29:
			return 'TIMESTAMP WITH TIME ZONE';
		case 23:
			return 'BOOLEAN';
		case 24:
			return 'DECFLOAT(16)';
		case 25:
			return 'DECFLOAT(34)';
		case 14:
			return `CHAR(${num(f.CHARLEN) ?? num(f.FIELD_LENGTH)})${charset()}`;
		case 37:
			return `VARCHAR(${num(f.CHARLEN) ?? num(f.FIELD_LENGTH)})${charset()}`;
		case 40:
			return `CSTRING(${num(f.CHARLEN) ?? num(f.FIELD_LENGTH)})${charset()}`;
		case 261:
			return sub === 1 ? 'BLOB SUB_TYPE TEXT' : sub === 0 ? 'BLOB SUB_TYPE BINARY' : `BLOB SUB_TYPE ${sub}`;
		default:
			return `UNKNOWN(${type})`;
	}
}

/** `DEFAULT 'x'` → `'x'` */
function defaultSource(source: string | undefined): string | undefined {
	return source?.replace(/^\s*default\s+/i, '').trim() || undefined;
}

/** `(x)` → `x`, when the outer parentheses enclose all of it. */
function unwrap(source: string): string {
	const text = source.trim();
	if (!text.startsWith('(') || !text.endsWith(')')) return text;
	let depth = 0;
	let quote: string | undefined;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quote) {
			if (ch === quote) quote = undefined;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === '(') depth++;
		else if (ch === ')' && --depth === 0 && i < text.length - 1) return text;
	}
	return text.slice(1, -1).trim();
}

/** `CHECK (x > 0)` → `x > 0` */
function checkSource(source: string): string {
	return unwrap(source.trim().replace(/^check\s*/i, ''));
}

export interface FirebirdIntrospection {
	snapshot: FirebirdSnapshot;
	/** Server major version. */
	major: number;
	warnings: string[];
	/**
	 * Legacy UDFs (`DECLARE EXTERNAL FUNCTION`), as declarations. Read only:
	 * not in the snapshot, so generate and push leave them alone.
	 */
	externalFunctions: string[];
}

export async function introspect(query: FirebirdIntrospectionQuery, options: FirebirdIntrospectOptions = {}): Promise<FirebirdIntrospection> {
	const [info] = await query(
		`select rdb$get_context('SYSTEM', 'ENGINE_VERSION') as V, trim(rdb$character_set_name) as CS from rdb$database`,
	);
	const major = Number(String(info!.V).split('.')[0]);
	const defaultCharset = str(info!.CS) ?? 'NONE';
	const schemas = major >= 6;
	const s = (alias: string, as = 'SCHEMA_NAME', column = 'rdb$schema_name') => (schemas ? `, trim(${alias}.${column}) as ${as}` : '');
	/** SQL SECURITY (Firebird 4+): a column to select, then `{ sqlSecurity }` from the row. */
	const sec = (alias: string) => (major >= 4 ? `, ${alias}.rdb$sql_security as SQL_SECURITY` : '');
	const sqlSecurity = (r: Record<string, unknown>): { sqlSecurity?: 'definer' | 'invoker' } => {
		const v = r.SQL_SECURITY;
		if (v === null || v === undefined) return {};
		return { sqlSecurity: v === true || Number(v) === 1 ? 'definer' : 'invoker' };
	};
	const exclude = new Set(options.exclude ?? []);
	const warnings: string[] = [];

	const charsets = new Map<number, string>();
	for (const r of await query('select rdb$character_set_id as ID, trim(rdb$character_set_name) as NAME from rdb$character_sets')) {
		charsets.set(Number(r.ID), String(r.NAME).trim());
	}

	/** A name qualified by its schema on Firebird 6. */
	const k = (r: Record<string, unknown>, name: unknown, schemaField = 'SCHEMA_NAME') =>
		`${schemas ? str(r[schemaField]) : ''}\0${str(name)}`;
	const schemaOf = (r: Record<string, unknown>, field = 'SCHEMA_NAME') => {
		const v = schemas ? str(r[field]) : undefined;
		return v && v !== 'PUBLIC' ? v : undefined;
	};

	const snapshot = emptySnapshot();
	if (schemas) {
		for (const r of await query(`select trim(rdb$schema_name) as NAME from rdb$schemas where coalesce(rdb$system_flag, 0) = 0 order by rdb$schema_name`)) {
			const name = str(r.NAME)!;
			if (name !== 'PUBLIC') snapshot.schemas.push(name);
		}
	}
	const tables = new Map<string, FirebirdTableSnapshot>();
	const relations = await query(
		`select trim(r.rdb$relation_name) as NAME${sec('r')}${s('r')} from rdb$relations r
		 where coalesce(r.rdb$system_flag, 0) = 0 and r.rdb$view_blr is null and coalesce(r.rdb$relation_type, 0) = 0
		 order by r.rdb$relation_name`,
	);
	for (const r of relations) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const schema = schemaOf(r);
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
		tables.set(k(r, name), { name, schema, columns: {}, uniques: {}, foreignKeys: {}, indexes: {}, checks: {}, ...sqlSecurity(r) });
	}
	const tableOf = (r: Record<string, unknown>, field = 'RELATION_NAME') => tables.get(k(r, r[field]));

	const views = new Map<string, FirebirdViewSnapshot>();
	for (const r of await query(
		`select trim(r.rdb$relation_name) as NAME, r.rdb$view_source as SOURCE${s('r')} from rdb$relations r
		 where coalesce(r.rdb$system_flag, 0) = 0 and r.rdb$view_blr is not null
		 order by r.rdb$relation_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const schema = schemaOf(r);
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
		views.set(k(r, name), { name, ...(schema ? { schema } : {}), definition: String(r.SOURCE ?? '').trim(), columns: {} });
	}

	for (const r of await query(
		`select trim(g.rdb$generator_name) as NAME, g.rdb$initial_value as START_WITH, g.rdb$generator_increment as INCREMENT${s('g')}
		 from rdb$generators g where coalesce(g.rdb$system_flag, 0) = 0 order by g.rdb$generator_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const schema = schemaOf(r);
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
		const start = num(r.START_WITH);
		const increment = num(r.INCREMENT);
		const sequence: FirebirdSequenceSnapshot = {
			name,
			...(schema ? { schema } : {}),
			...(start !== undefined && start !== 0 && start !== 1 ? { startWith: start } : {}),
			...(increment !== undefined && increment !== 1 ? { increment } : {}),
		};
		snapshot.sequences![tableKey(sequence)] = sequence;
	}

	const fields = await query(
		`select trim(rf.rdb$relation_name) as RELATION_NAME, trim(rf.rdb$field_name) as NAME, rf.rdb$null_flag as NULL_FLAG,
		        trim(rf.rdb$field_source) as FIELD_SOURCE${s('rf', 'FIELD_SOURCE_SCHEMA', 'rdb$field_source_schema_name')},
		        rf.rdb$default_source as DEFAULT_SOURCE, rf.rdb$identity_type as IDENTITY_TYPE,
		        f.rdb$field_type as FIELD_TYPE, f.rdb$field_sub_type as FIELD_SUB_TYPE, f.rdb$field_length as FIELD_LENGTH,
		        f.rdb$field_precision as FIELD_PRECISION, f.rdb$field_scale as FIELD_SCALE, f.rdb$character_length as CHARLEN,
		        f.rdb$character_set_id as CHARACTER_SET_ID, f.rdb$null_flag as DOMAIN_NULL_FLAG, f.rdb$default_source as DOMAIN_DEFAULT_SOURCE,
		        f.rdb$computed_source as COMPUTED_SOURCE, g.rdb$initial_value as IDENTITY_START, g.rdb$generator_increment as IDENTITY_INCREMENT${s('rf')}
		 from rdb$relation_fields rf
		 join rdb$fields f on f.rdb$field_name = rf.rdb$field_source${schemas ? ' and f.rdb$schema_name = rf.rdb$field_source_schema_name' : ''}
		 left join rdb$generators g on g.rdb$generator_name = rf.rdb$generator_name${schemas ? ' and g.rdb$schema_name = rf.rdb$schema_name' : ''}
		 where coalesce(rf.rdb$system_flag, 0) = 0
		 order by rf.rdb$relation_name, rf.rdb$field_position`,
	);
	for (const f of fields) {
		const table = tableOf(f);
		const view = table ? undefined : views.get(k(f, f.RELATION_NAME));
		if (view) {
			const name = str(f.NAME)!;
			view.columns![name] = { name, type: fieldType(f, (id) => charsets.get(id), defaultCharset) };
			continue;
		}
		if (!table) continue;
		const name = str(f.NAME)!;
		const source = str(f.FIELD_SOURCE) ?? '';
		// a column of a domain: its type is the domain, and only its own NOT NULL and default count
		const domain = !source.startsWith('RDB$') ? { name: source, schema: schemaOf(f, 'FIELD_SOURCE_SCHEMA') } : undefined;
		const type = domain ? domainRef(domain) : fieldType(f, (id) => charsets.get(id), defaultCharset);
		const computed = str(f.COMPUTED_SOURCE);
		if (computed) {
			table.columns[name] = { name, type, notNull: false, generated: unwrap(computed) };
			continue;
		}
		const identity = num(f.IDENTITY_TYPE);
		const def = defaultSource(str(f.DEFAULT_SOURCE) ?? (domain ? undefined : str(f.DOMAIN_DEFAULT_SOURCE)));
		const start = num(f.IDENTITY_START);
		const increment = num(f.IDENTITY_INCREMENT);
		table.columns[name] = {
			name,
			type,
			notNull: num(f.NULL_FLAG) === 1 || (!domain && num(f.DOMAIN_NULL_FLAG) === 1),
			...(identity === undefined && def !== undefined ? { default: def } : {}),
			...(identity === 0 ? { identity: 'always' as const } : identity === 1 ? { identity: 'byDefault' as const } : {}),
			...(identity !== undefined && start !== undefined && start !== 0 && start !== 1 ? { identityStart: start } : {}),
			...(identity !== undefined && increment !== undefined && increment !== 1 ? { identityIncrement: increment } : {}),
		};
	}

	const segments = new Map<string, string[]>();
	for (const r of await query(
		`select trim(rdb$index_name) as INDEX_NAME, trim(rdb$field_name) as FIELD_NAME${s('i', 'SCHEMA_NAME')} from rdb$index_segments i order by rdb$index_name, rdb$field_position`,
	)) {
		const key = k(r, r.INDEX_NAME);
		segments.set(key, [...(segments.get(key) ?? []), str(r.FIELD_NAME)!]);
	}

	const constraints = await query(
		`select trim(c.rdb$constraint_name) as NAME, trim(c.rdb$constraint_type) as TYPE, trim(c.rdb$relation_name) as RELATION_NAME,
		        trim(c.rdb$index_name) as INDEX_NAME${s('c')}
		 from rdb$relation_constraints c`,
	);
	const byName = new Map(constraints.map((c) => [k(c, c.NAME), c]));
	const constraintIndexes = new Set(constraints.filter((c) => c.INDEX_NAME).map((c) => k(c, c.INDEX_NAME)));
	const refs = new Map(
		(
			await query(
				`select trim(rdb$constraint_name) as NAME, trim(rdb$const_name_uq) as UQ, trim(rdb$update_rule) as UPDATE_RULE,
				        trim(rdb$delete_rule) as DELETE_RULE${s('r')}${s('r', 'UQ_SCHEMA_NAME', 'rdb$const_schema_name_uq')}
				 from rdb$ref_constraints r`,
			)
		).map((r) => [k(r, r.NAME), r]),
	);
	const checkTriggers = new Map<string, string>();
	for (const r of await query(
		`select trim(cc.rdb$constraint_name) as NAME, t.rdb$trigger_source as SOURCE${s('cc')}
		 from rdb$check_constraints cc join rdb$triggers t on t.rdb$trigger_name = cc.rdb$trigger_name${schemas ? ' and t.rdb$schema_name = cc.rdb$schema_name' : ''}`,
	)) {
		if (r.SOURCE) checkTriggers.set(k(r, r.NAME), String(r.SOURCE));
	}

	for (const c of constraints) {
		const table = tableOf(c);
		if (!table) continue;
		const name = str(c.NAME)!;
		const columns = segments.get(k(c, c.INDEX_NAME)) ?? [];
		switch (str(c.TYPE)) {
			case 'PRIMARY KEY':
				table.primaryKey = { name, columns };
				break;
			case 'UNIQUE':
				table.uniques[name] = { name, columns };
				break;
			case 'CHECK': {
				const source = checkTriggers.get(k(c, c.NAME));
				if (source) table.checks[name] = { name, value: checkSource(source) };
				break;
			}
			case 'FOREIGN KEY': {
				const ref = refs.get(k(c, c.NAME));
				const target = ref && byName.get(k(ref, ref.UQ, 'UQ_SCHEMA_NAME'));
				if (!ref || !target) break;
				const schemaTo = schemaOf(target);
				table.foreignKeys[name] = {
					name,
					columns,
					tableTo: str(target.RELATION_NAME)!,
					...(schemaTo ? { schemaTo } : {}),
					columnsTo: segments.get(k(target, target.INDEX_NAME)) ?? [],
					onDelete: RULES[str(ref.DELETE_RULE) ?? ''] ?? 'no action',
					onUpdate: RULES[str(ref.UPDATE_RULE) ?? ''] ?? 'no action',
				};
				break;
			}
		}
	}

	for (const i of await query(
		`select trim(i.rdb$index_name) as NAME, trim(i.rdb$relation_name) as RELATION_NAME, i.rdb$unique_flag as UNIQUE_FLAG,
		        i.rdb$index_type as INDEX_TYPE, i.rdb$expression_source as EXPRESSION_SOURCE
		        ${major >= 5 ? ', i.rdb$condition_source as CONDITION_SOURCE' : ''}${s('i')}
		 from rdb$indices i where coalesce(i.rdb$system_flag, 0) = 0`,
	)) {
		const table = tableOf(i);
		if (!table || constraintIndexes.has(k(i, i.NAME))) continue;
		const name = str(i.NAME)!;
		const where = str(i.CONDITION_SOURCE)?.replace(/^where\s+/i, '');
		const expression = str(i.EXPRESSION_SOURCE);
		// Firebird 6 leaves internal RDB$TEMP_DEPEND_* indexes without segments behind
		if (!expression && !segments.get(k(i, i.NAME))?.length) continue;
		table.indexes[name] = {
			name,
			columns: expression ? [] : (segments.get(k(i, i.NAME)) ?? []),
			...(expression ? { expression: unwrap(expression) } : {}),
			unique: num(i.UNIQUE_FLAG) === 1,
			descending: num(i.INDEX_TYPE) === 1,
			...(where ? { where } : {}),
		};
	}

	/* ---- domains ---- */
	for (const r of await query(
		`select trim(f.rdb$field_name) as NAME, f.rdb$field_type as FIELD_TYPE, f.rdb$field_sub_type as FIELD_SUB_TYPE,
		        f.rdb$field_length as FIELD_LENGTH, f.rdb$field_precision as FIELD_PRECISION, f.rdb$field_scale as FIELD_SCALE,
		        f.rdb$character_length as CHARLEN, f.rdb$character_set_id as CHARACTER_SET_ID, f.rdb$null_flag as NULL_FLAG,
		        f.rdb$default_source as DEFAULT_SOURCE, f.rdb$validation_source as VALIDATION_SOURCE${s('f')}
		 from rdb$fields f
		 where coalesce(f.rdb$system_flag, 0) = 0 and f.rdb$field_name not starting with 'RDB$'
		 order by f.rdb$field_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const schema = schemaOf(r);
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
		const def = defaultSource(str(r.DEFAULT_SOURCE));
		const check = str(r.VALIDATION_SOURCE);
		const domain: FirebirdDomainSnapshot = {
			name,
			...(schema ? { schema } : {}),
			type: fieldType(r, (id) => charsets.get(id), defaultCharset),
			...(num(r.NULL_FLAG) === 1 ? { notNull: true } : {}),
			...(def !== undefined ? { default: def } : {}),
			...(check ? { check: checkSource(check) } : {}),
		};
		snapshot.domains![tableKey(domain)] = domain;
	}

	/* ---- triggers ---- */
	for (const r of await query(
		`select trim(t.rdb$trigger_name) as NAME, trim(t.rdb$relation_name) as RELATION_NAME, t.rdb$trigger_type as TRIGGER_TYPE,
		        t.rdb$trigger_sequence as TRIGGER_POSITION, t.rdb$trigger_inactive as INACTIVE, t.rdb$trigger_source as SOURCE${sec('t')}${s('t')}
		 from rdb$triggers t
		 where coalesce(t.rdb$system_flag, 0) = 0 and t.rdb$relation_name is not null
		   and not exists (select 1 from rdb$check_constraints c where c.rdb$trigger_name = t.rdb$trigger_name)
		 order by t.rdb$relation_name, t.rdb$trigger_name`,
	)) {
		const name = str(r.NAME)!;
		const table = tableOf(r);
		if (exclude.has(name) || exclude.has(str(r.RELATION_NAME)!)) continue;
		if (!table) {
			if (views.has(k(r, r.RELATION_NAME))) warnings.push(`trigger ${name} is on view ${str(r.RELATION_NAME)}: triggers on views are not read`);
			continue;
		}
		const type = num(r.TRIGGER_TYPE)!;
		const source = str(r.SOURCE);
		if (!source) {
			warnings.push(`trigger ${name}: its source is not stored; left out`);
			continue;
		}
		// Firebird's encoding: bit 0 of (type - 1) is the phase, then 2 bits per action slot
		const events = [1, 2, 3]
			.map((slot) => ((type + 1) >> (slot * 2 - 1)) & 3)
			.filter(Boolean)
			.map((a) => (['insert', 'update', 'delete'] as const)[a - 1]!);
		const trigger: FirebirdTriggerSnapshot = {
			name,
			...(table.schema ? { schema: table.schema } : {}),
			table: table.name,
			timing: ((type - 1) & 1) === 0 ? 'before' : 'after',
			events: triggerEvents(events),
			position: num(r.TRIGGER_POSITION) ?? 0,
			active: num(r.INACTIVE) !== 1,
			...sqlSecurity(r),
			body: psql(source.replace(/^\s*as\b/i, '')),
		};
		snapshot.triggers![tableKey(trigger)] = trigger;
	}

	/* ---- procedures and functions ---- */
	const parameter = (r: Record<string, unknown>, routine: string): FirebirdParameterSnapshot => {
		const name = str(r.NAME) ?? '';
		const source = str(r.FIELD_SOURCE) ?? '';
		if (!source.startsWith('RDB$')) warnings.push(`${routine}: parameter ${name} has domain ${source}; read as its type`);
		const def = str(r.DEFAULT_SOURCE)?.replace(/^(=|default\b)\s*/i, '').trim();
		return {
			name,
			type: fieldType(r, (id) => charsets.get(id), defaultCharset),
			...(num(r.NULL_FLAG) === 1 ? { notNull: true } : {}),
			...(def ? { default: def } : {}),
		};
	};
	const fieldColumns = `f.rdb$field_type as FIELD_TYPE, f.rdb$field_sub_type as FIELD_SUB_TYPE, f.rdb$field_length as FIELD_LENGTH,
		        f.rdb$field_precision as FIELD_PRECISION, f.rdb$field_scale as FIELD_SCALE, f.rdb$character_length as CHARLEN,
		        f.rdb$character_set_id as CHARACTER_SET_ID`;
	const fieldJoin = (alias: string) =>
		`join rdb$fields f on f.rdb$field_name = ${alias}.rdb$field_source${schemas ? ` and f.rdb$schema_name = ${alias}.rdb$field_source_schema_name` : ''}`;
	const routineSchema = (r: Record<string, unknown>) => {
		const schema = schemaOf(r);
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
		return schema;
	};

	const procedures = new Map<string, FirebirdProcedureSnapshot>();
	for (const r of await query(
		`select trim(p.rdb$procedure_name) as NAME, p.rdb$procedure_source as SOURCE${sec('p')}${s('p')}
		 from rdb$procedures p where coalesce(p.rdb$system_flag, 0) = 0 and p.rdb$package_name is null order by p.rdb$procedure_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const source = str(r.SOURCE);
		if (!source) {
			warnings.push(`procedure ${name}: its source is not stored; left out`);
			continue;
		}
		const schema = routineSchema(r);
		procedures.set(k(r, name), { name, ...(schema ? { schema } : {}), input: [], output: [], ...sqlSecurity(r), body: psql(source) });
	}
	for (const r of await query(
		`select trim(p.rdb$procedure_name) as ROUTINE, trim(p.rdb$parameter_name) as NAME, p.rdb$parameter_type as PARAMETER_TYPE,
		        p.rdb$null_flag as NULL_FLAG, p.rdb$default_source as DEFAULT_SOURCE, trim(p.rdb$field_source) as FIELD_SOURCE, ${fieldColumns}${s('p')}
		 from rdb$procedure_parameters p ${fieldJoin('p')}
		 where p.rdb$package_name is null
		 order by p.rdb$procedure_name, p.rdb$parameter_type, p.rdb$parameter_number`,
	)) {
		const procedure = procedures.get(k(r, r.ROUTINE));
		if (!procedure) continue;
		(num(r.PARAMETER_TYPE) === 1 ? procedure.output : procedure.input).push(parameter(r, `procedure ${procedure.name}`));
	}

	const functions = new Map<string, FirebirdFunctionSnapshot & { returnArgument: number }>();
	for (const r of await query(
		`select trim(f.rdb$function_name) as NAME, f.rdb$function_source as SOURCE, f.rdb$deterministic_flag as DETERMINISTIC_FLAG,
		        f.rdb$return_argument as RETURN_ARGUMENT${sec('f')}${s('f')}
		 from rdb$functions f
		 where coalesce(f.rdb$system_flag, 0) = 0 and f.rdb$package_name is null and coalesce(f.rdb$legacy_flag, 0) = 0
		 order by f.rdb$function_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const source = str(r.SOURCE);
		if (!source) {
			warnings.push(`function ${name}: its source is not stored; left out`);
			continue;
		}
		const schema = routineSchema(r);
		functions.set(k(r, name), {
			name,
			...(schema ? { schema } : {}),
			input: [],
			returns: '',
			...(num(r.DETERMINISTIC_FLAG) === 1 ? { deterministic: true } : {}),
			...sqlSecurity(r),
			body: psql(source),
			returnArgument: num(r.RETURN_ARGUMENT) ?? 0,
		});
	}
	for (const r of await query(
		`select trim(a.rdb$function_name) as ROUTINE, trim(a.rdb$argument_name) as NAME, a.rdb$argument_position as ARGUMENT_POSITION,
		        a.rdb$null_flag as NULL_FLAG, a.rdb$default_source as DEFAULT_SOURCE, trim(a.rdb$field_source) as FIELD_SOURCE, ${fieldColumns}${s('a')}
		 from rdb$function_arguments a ${fieldJoin('a')}
		 where a.rdb$package_name is null
		 order by a.rdb$function_name, a.rdb$argument_position`,
	)) {
		const fn = functions.get(k(r, r.ROUTINE));
		if (!fn) continue;
		const p = parameter(r, `function ${fn.name}`);
		if (num(r.ARGUMENT_POSITION) === fn.returnArgument) fn.returns = p.type;
		else fn.input.push(p);
	}

	/* ---- packages ---- */
	for (const r of await query(
		`select trim(p.rdb$package_name) as NAME, p.rdb$package_header_source as HEADER, p.rdb$package_body_source as BODY${sec('p')}${s('p')}
		 from rdb$packages p where coalesce(p.rdb$system_flag, 0) = 0 order by p.rdb$package_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const header = str(r.HEADER);
		if (!header) {
			warnings.push(`package ${name}: its source is not stored; left out`);
			continue;
		}
		const schema = routineSchema(r);
		const body = str(r.BODY);
		const pkg: FirebirdPackageSnapshot = { name, ...(schema ? { schema } : {}), header: psql(header), ...sqlSecurity(r), ...(body ? { body: psql(body) } : {}) };
		snapshot.packages![tableKey(pkg)] = pkg;
	}

	/* ---- legacy UDFs: read only ---- */
	const externalFunctions: string[] = [];
	const udfs = new Map<string, { name: string; schema?: string; module: string; entry: string; returnArgument: number; args: Record<string, unknown>[] }>();
	for (const r of await query(
		`select trim(f.rdb$function_name) as NAME, trim(f.rdb$module_name) as MODULE_NAME, trim(f.rdb$entrypoint) as ENTRYPOINT,
		        f.rdb$return_argument as RETURN_ARGUMENT${s('f')}
		 from rdb$functions f
		 where coalesce(f.rdb$system_flag, 0) = 0 and f.rdb$legacy_flag = 1
		 order by f.rdb$function_name`,
	)) {
		const name = str(r.NAME)!;
		if (exclude.has(name)) continue;
		const schema = schemaOf(r);
		udfs.set(k(r, name), { name, ...(schema ? { schema } : {}), module: str(r.MODULE_NAME) ?? '', entry: str(r.ENTRYPOINT) ?? '', returnArgument: num(r.RETURN_ARGUMENT) ?? 0, args: [] });
	}
	if (udfs.size) {
		for (const r of await query(
			`select trim(a.rdb$function_name) as ROUTINE, a.rdb$argument_position as ARGUMENT_POSITION, a.rdb$mechanism as MECHANISM,
			        ${fieldColumns.replace(/\bf\./g, 'a.')}${s('a')}
			 from rdb$function_arguments a
			 where a.rdb$package_name is null
			 order by a.rdb$function_name, a.rdb$argument_position`,
		)) {
			udfs.get(k(r, r.ROUTINE))?.args.push(r);
		}
		const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
		const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
		const type = (a: Record<string, unknown>) => fieldType(a, (id) => charsets.get(id), defaultCharset);
		// as isql's extract writes them: arguments by reference (1, the default), by descriptor (2), scalar array (4) or
		// reference with null (5); the result also by value (0), and negative to be freed (FREE_IT)
		const passing = (mechanism: number) => ({ 2: ' BY DESCRIPTOR', 4: ' BY SCALAR_ARRAY', 5: ' NULL' } as Record<number, string>)[mechanism] ?? '';
		for (const udf of udfs.values()) {
			const inputs = udf.args.filter((a) => udf.returnArgument !== 0 || num(a.ARGUMENT_POSITION) !== 0);
			const result = udf.args.find((a) => num(a.ARGUMENT_POSITION) === 0);
			const mechanism = num(result?.MECHANISM) ?? 1;
			const returns =
				udf.returnArgument !== 0
					? `PARAMETER ${udf.returnArgument}`
					: `${result ? type(result) : 'INTEGER'}${({ 0: ' BY VALUE', 2: ' BY DESCRIPTOR' } as Record<number, string>)[Math.abs(mechanism)] ?? ''}${mechanism < 0 ? ' FREE_IT' : ''}`;
			externalFunctions.push(
				`DECLARE EXTERNAL FUNCTION ${udf.schema ? `${quote(udf.schema)}.` : ''}${quote(udf.name)}` +
					`${inputs.length ? `\n  ${inputs.map((a) => `${type(a)}${passing(num(a.MECHANISM) ?? 1)}`).join(',\n  ')}` : ''}` +
					`\n  RETURNS ${returns}\n  ENTRY_POINT ${literal(udf.entry)} MODULE_NAME ${literal(udf.module)};`,
			);
			warnings.push(`legacy UDF ${udf.schema ? `${udf.schema}.` : ''}${udf.name} (${udf.module}): read only, written as a comment; generate and push leave it alone`);
		}
	}

	for (const table of tables.values()) snapshot.tables[tableKey(table)] = table;
	for (const view of views.values()) snapshot.views![tableKey(view)] = view;
	for (const procedure of procedures.values()) snapshot.procedures![tableKey(procedure)] = procedure;
	for (const { returnArgument: _, ...fn } of functions.values()) snapshot.functions![tableKey(fn)] = fn;
	return { snapshot, major, warnings, externalFunctions };
}
