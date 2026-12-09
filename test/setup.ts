import * as Firebird from 'node-firebird';

/** Connection used by the integration tests. Override with FIREBIRD_* env variables. */
export const connection: Firebird.Options = {
	host: process.env.FIREBIRD_HOST ?? '127.0.0.1',
	port: Number(process.env.FIREBIRD_PORT ?? 3050),
	database: process.env.FIREBIRD_DATABASE ?? `/var/lib/firebird/data/drizzle-test-${process.pid}.fdb`,
	user: process.env.FIREBIRD_USER ?? 'SYSDBA',
	password: process.env.FIREBIRD_PASSWORD ?? 'masterkey',
	blobAsText: true,
};

export function attachOrCreate(options: Firebird.Options = connection): Promise<Firebird.Database> {
	return new Promise((resolve, reject) =>
		Firebird.attachOrCreate(options, (err, db) => (err ? reject(err) : resolve(db))),
	);
}
