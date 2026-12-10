import { desc, eq } from 'drizzle-orm';
import { FirebirdBrowser } from 'firebird-wasm/browser';
import { drizzle, migrate } from 'drizzle-firebird/wasm';
import * as schema from './schema';

const status = document.getElementById('status')!;
const list = document.getElementById('notes')!;
const form = document.getElementById('add') as HTMLFormElement;
const input = document.getElementById('title') as HTMLInputElement;

// The engine runs in a Worker and saves the database to IndexedDB under
// 'drizzle-notes' (debounced after writes). `types: { binary: true }` is
// required by drizzle-firebird: binary values arrive as bytes.
const engine = new FirebirdBrowser('drizzle-notes', {
	worker: new Worker(new URL('./engine-worker.js', import.meta.url)),
	types: { binary: true },
});
const db = drizzle(engine, { schema });

// Migrations are bundled as text: the same files drizzle-kit or the Node
// migrator use, recorded in the same __drizzle_migrations table.
const migrations = import.meta.glob<string>('../migrations/*.sql', { query: '?raw', import: 'default', eager: true });

async function render() {
	const me = await db.query.authors.findFirst({
		where: eq(schema.authors.name, 'me'),
		with: { notes: { orderBy: desc(schema.notes.id) } },
	});
	list.replaceChildren(
		...(me?.notes ?? []).map((note) => {
			const li = document.createElement('li');
			li.textContent = `${note.title} — ${note.createdAt.toLocaleString()}`;
			return li;
		}),
	);
	list.dataset.count = String(me?.notes.length ?? 0);
}

form.addEventListener('submit', async (event) => {
	event.preventDefault();
	const title = input.value.trim();
	if (!title) return;
	const [me] = await db.select({ id: schema.authors.id }).from(schema.authors).where(eq(schema.authors.name, 'me'));
	await db.insert(schema.notes).values({ authorId: me!.id, title });
	await engine.persist(); // save now rather than after the debounce
	input.value = '';
	await render();
});

try {
	const applied = await migrate(db, { migrations });
	await render();
	status.textContent = `Ready${applied.length ? `, applied ${applied.map((m) => m.name).join(', ')}` : ''}.`;
	status.dataset.ready = 'true';
} catch (err) {
	status.textContent = String(err instanceof Error ? err.message : err);
	status.dataset.error = status.textContent;
}
