export { drizzle, FirebirdDatabase } from './driver.js';
export type { FirebirdDatabaseWithClient, FirebirdDrizzleConfig } from './driver.js';
export { FirebirdDialect, FirebirdStatementList } from './dialect.js';
export type { FirebirdDialectConfig, FirebirdIdentifierCase, FirebirdQuery } from './dialect.js';
export { FirebirdPreparedQuery, FirebirdSession, FirebirdTransaction } from './session.js';
export type {
	FirebirdClient,
	FirebirdExecutor,
	FirebirdQueryResult,
	FirebirdQueryResultHKT,
	FirebirdTransactionConfig,
} from './session.js';
export { blob, date, decfloat, int128, time, timestamp, uuid } from './columns.js';
export { containing, ilike, notIlike, startingWith } from './expressions.js';
export { excluded, FirebirdInsertBase, FirebirdInsertBuilder } from './insert.js';
export type { FirebirdUpsertConfig } from './insert.js';
export { firebirdCastType } from './dialect.js';
export {
	callFunction,
	executeProcedure,
	firebirdDomain,
	firebirdFunction,
	firebirdPackage,
	firebirdProcedure,
	firebirdSchema,
	firebirdSequence,
	firebirdTrigger,
	firebirdView,
	FirebirdFunction,
	FirebirdPackage,
	FirebirdProcedure,
	FirebirdTrigger,
	nextValue,
	selectProcedure,
	sqlSecurity,
} from './schema.js';
export type {
	FirebirdDomain,
	FirebirdDomainConfig,
	FirebirdFunctionConfig,
	FirebirdPackageConfig,
	FirebirdSqlSecurity,
	FirebirdParameter,
	FirebirdProcedureConfig,
	FirebirdTriggerConfig,
	FirebirdTriggerEvent,
} from './schema.js';

// Schema building blocks that work unchanged on Firebird.
export {
	pgTable as firebirdTable,
	alias,
	bigint,
	boolean,
	char,
	check,
	customType,
	decimal,
	doublePrecision,
	foreignKey,
	index,
	integer,
	json,
	numeric,
	primaryKey,
	real,
	smallint,
	text,
	unique,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/pg-core';
export { migrate, readMigrations } from './migrator.js';
export type { FirebirdMigrateOptions, FirebirdMigration, FirebirdMigrationConfig } from './migrator.js';
export { splitStatements } from './sql-splitter.js';
export { iterate } from './iterate.js';
export { FirebirdRelationalQuery, FirebirdRelationalQueryBuilder } from './relational.js';
